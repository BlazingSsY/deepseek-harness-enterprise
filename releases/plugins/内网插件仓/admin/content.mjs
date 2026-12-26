import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { ApiError, semver, validPackageName } from './archive.mjs';

export const CLIENT_BASELINE = '0.2.1-kylin';
export const ACCEPTED_CLIENT_BASELINES = /^(?:0\.2\.1(?:-kylin(?:\.[1-9]\d*)?)?|0\.2\.1-rc\.5(?:-kylin\.[1-9]\d*)?)$/;
// Retain legacy category IDs for standalone Skills and previously published uploads.
export const CATEGORIES = Object.freeze({ security: '安全与权限', tools: '工具与能力', workflow: '工作流与自动化', sessions: '会话与消息', memory: '记忆', skills: '技能包', development: '开发与运行时', documents: '文档与渲染', ui: 'UI 增强', spreadsheets: 'Excel 与表格', databases: '数据库', knowledge: '知识库与笔记', images: '图片处理', files: '文件与工作区', collaboration: '协作辅助', data: '数据整理', office: '文档与表格' });
export const MAX_INDEX_BYTES = 4 * 1024 * 1024;
export const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const text = (v, max = 2000) => typeof v === 'string' && v.length <= max;
const slug = v => typeof v === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(v);
const hash = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const localized = (v, limit) => object(v) && Object.keys(v).length > 0 && Object.keys(v).length <= 20 && Object.entries(v).every(([k,t]) => /^[A-Za-z][A-Za-z0-9-]*$/.test(k) && text(t, limit));
const fail = message => { throw new Error(message); };
export const architectures = v => Array.isArray(v) && v.length > 0 && v.length <= 2 && new Set(v).size === v.length && v.every(a => ['amd64','arm64'].includes(a));
const parseWarehouseVersion = v => {
  const m = /^(.*)-intranet\.(\d+)$/.exec(v);
  return m && semver.valid(m[1]) ? { base: m[1], rev: Number(m[2]) } : { base: v, rev: 0 };
};
const compareWarehouseVersions = (a, b) => {
  const pa = parseWarehouseVersion(a), pb = parseWarehouseVersion(b);
  const stabilityDiff = Number(Boolean(semver.prerelease(pa.base))) - Number(Boolean(semver.prerelease(pb.base)));
  if (stabilityDiff !== 0) return stabilityDiff;
  const baseDiff = semver.rcompare(pa.base, pb.base);
  if (baseDiff !== 0) return baseDiff;
  return pb.rev - pa.rev;
};
export const versionSort = (a, b) => compareWarehouseVersions(a.version, b.version);

export async function readBytes(filename, maxBytes) {
  const file = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes) fail('Not a bounded regular file');
    const bytes = await file.readFile();
    if (bytes.length > maxBytes) fail('File exceeds size limit');
    return bytes;
  } finally { await file.close(); }
}
export async function readJson(filename, fallback) {
  try { return JSON.parse(await readBytes(filename, MAX_INDEX_BYTES)); }
  catch (error) { if (error.code === 'ENOENT' && fallback !== undefined) return structuredClone(fallback); throw error; }
}
export async function atomicJson(filename, value) {
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
  if (bytes.length > MAX_INDEX_BYTES) throw new ApiError(409, 'MARKET_LIMIT', '目录已达到容量上限，请管理员整理后重试。');
  const temp = `${filename}.${randomUUID()}.tmp`;
  try { await fs.writeFile(temp, bytes, { mode: 0o600, flag: 'wx' }); await fs.rename(temp, filename); }
  finally { await fs.unlink(temp).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
}
export function validatePlugin(plugin, categories = CATEGORIES) {
  if (!object(plugin) || !validPackageName(plugin.name) || !localized(plugin.title,256) || !localized(plugin.description,20000) || !object(plugin.metadata) || !Object.hasOwn(categories,plugin.metadata.category)) fail('Invalid market plugin');
  validateVersions(plugin.versions, false);
}
function validateVersions(versions, skill) {
  if (!Array.isArray(versions) || !versions.length || versions.length > 200) fail('Invalid version collection');
  const seen = new Set();
  for (const v of versions) {
    if (!object(v) || !text(v.version,128) || semver.valid(v.version) !== v.version || seen.has(v.version) || !Number.isSafeInteger(v.publishTimestamp) || v.publishTimestamp < 0) fail('Invalid market version');
    if (skill ? !hash(v.sha256) || !Number.isSafeInteger(v.bytes) || v.bytes <= 0 || v.bytes > 64*1024*1024 : !object(v.source) || v.source.type !== 'npm') fail('Invalid version source');
    if (v.warehouse !== undefined) {
      const w=v.warehouse;
      if (!object(w) || (w.archiveName!==undefined && (typeof w.archiveName!=='string' || !/^[A-Za-z0-9@._-]+\.tgz$/.test(w.archiveName))) || (w.runtimeCondition!==undefined && !['local','service','unknown'].includes(w.runtimeCondition)) || (w.architectures!==undefined && !architectures(w.architectures)) || (w.requirements!==undefined && !text(w.requirements,4000)) || (w.preview!==undefined && !text(w.preview,64000)) || (w.sha256!==undefined && !hash(w.sha256))) fail('Invalid public metadata');
    }
    seen.add(v.version);
  }
}
export function validateSkills(index) {
  if (!object(index) || !Array.isArray(index.skills) || index.skills.length > 1000) fail('Invalid Skills index');
  const seen = new Set();
  for (const s of index.skills) {
    if (!object(s) || !slug(s.name) || seen.has(s.name) || !text(s.title,256) || !text(s.description,20000) || !Object.hasOwn(CATEGORIES,s.category) || !text(s.license,200)) fail('Invalid Skill record');
    validateVersions(s.versions, true); seen.add(s.name);
  }
  return index;
}
export function validateVisibility(value) {
  if (!object(value) || value.schema!==1 || !Array.isArray(value.entries) || value.entries.length>2000) fail('Invalid visibility state');
  const seen=new Set();
  for (const e of value.entries) {
    const key=`${e.kind}:${e.name}`;
    if (!['plugin','skill'].includes(e.kind) || !(e.kind==='plugin'?validPackageName(e.name):slug(e.name)) || typeof e.hidden!=='boolean' || !text(e.updatedAt,100) || seen.has(key)) fail('Invalid visibility record');
    seen.add(key);
  }
  return value;
}
export function mergeSkills(base, overlay) {
  const map=new Map();
  for (const s of [...validateSkills(base).skills, ...validateSkills(overlay).skills]) {
    let existing=map.get(s.name);
    if (!existing) { map.set(s.name, structuredClone(s)); continue; }
    for (const v of s.versions) {
      const old=existing.versions.find(x=>x.version===v.version);
      if (old && (old.sha256!==v.sha256 || old.bytes!==v.bytes)) fail('Skill version conflicts with published bytes');
      if (!old) existing.versions.push(structuredClone(v));
    }
  }
  for (const s of map.values()) s.versions.sort(versionSort);
  return [...map.values()];
}
export function requiredChecks(archs) { return ['malware','vulnerabilities','secrets','source',...archs.flatMap(a=>[`install:${a}`,`capability:${a}`])]; }
export function validateEvidence(value, record, archs) {
  const reject=()=>{ throw new ApiError(422,'EVIDENCE_REQUIRED','请补齐与此包 SHA256、目标客户端和架构一致的逐项检测依据；未执行或失败的检测不能用于发布。'); };
  if (!object(value) || value.sha256!==record.sha256 || typeof value.clientBaseline!=='string' || !ACCEPTED_CLIENT_BASELINES.test(value.clientBaseline) || !architectures(archs) || !architectures(value.architectures) || [...archs].sort().join()!==[...value.architectures].sort().join() || !text(value.checkedAt,40) || !Number.isFinite(Date.parse(value.checkedAt)) || Date.parse(value.checkedAt)>Date.now() || !Array.isArray(value.checks) || value.checks.length!==requiredChecks(archs).length) reject();
  for (const check of requiredChecks(archs)) {
    const rows=value.checks.filter(c=>object(c) && c.check===check);
    if (rows.length!==1 || rows[0].status!=='passed' || !text(rows[0].tool,200) || !rows[0].tool.trim() || !text(rows[0].reference,1000) || !rows[0].reference.trim()) reject();
  }
  return { sha256:record.sha256, clientBaseline:value.clientBaseline, checkedAt:value.checkedAt, architectures:[...archs], checks:value.checks.map(c=>({check:c.check,status:c.status,tool:c.tool.trim(),reference:c.reference.trim()})) };
}
export function publicEvidence(e) {
  if (!e) return { source:'historical', summary:'历史版本；本次客户端及架构尚未复验' };
  return { source:'administrator-attested', checkedAt:e.checkedAt, clientBaseline:e.clientBaseline??CLIENT_BASELINE, architectures:e.architectures, checks:e.checks.map(c=>({check:c.check,status:c.status})), summary:'管理员提供的审核记录；上传服务未自动运行安全扫描' };
}

export async function createContentStore(options) {
  const marketDir=path.resolve(options.marketDir);
  const overlayDir=path.resolve(options.overlayDir);
  const base=await readJson(path.join(marketDir,'index.template.json'));
  if (!object(base.metadata) || !object(base.metadata.categories) || !Array.isArray(base.plugins)) fail('Invalid baseline');
  const categories={...base.metadata.categories,...Object.fromEntries(Object.entries(CATEGORIES).map(([k,v])=>[k,{title:{zh:v,en:k}}]))};
  for(const p of base.plugins) validatePlugin(p,categories);
  const baseSkills=validateSkills(await readJson(path.join(marketDir,'skills.json')));
  async function read(candidate = {}) {
    const overlay=candidate.plugins ?? await readJson(path.join(overlayDir,'extra-plugins.json'),{plugins:[]});
    if (!object(overlay) || !Array.isArray(overlay.plugins) || overlay.plugins.length>1000) fail('Invalid plugin overlay');
    const map=new Map(base.plugins.map(p=>[p.name,structuredClone(p)])),seen=new Set();
    for (const p of overlay.plugins) {
      validatePlugin(p,categories);
      if (seen.has(p.name)) fail('Duplicate overlay plugin'); seen.add(p.name);
      const old=map.get(p.name);
      if(!old) map.set(p.name,structuredClone(p));
      else {
        const mergedLabels = [...new Set([...(Array.isArray(old.metadata.labels) ? old.metadata.labels : []), ...(Array.isArray(p.metadata.labels) ? p.metadata.labels : []), 'admin-uploaded'])];
        old.title=p.title;old.description=p.description;old.metadata={...old.metadata,category:p.metadata.category,labels:mergedLabels};
        for(const v of p.versions) {
          const index=old.versions.findIndex(x=>x.version===v.version);
          if(index<0) old.versions.push(structuredClone(v));
          else if(v.warehouse) old.versions[index].warehouse=structuredClone(v.warehouse);
        }
      }
    }
    if(map.size>1000) fail('Too many plugins');
    for (const p of map.values()) { if(p.versions.length>200) fail('Too many versions');p.versions.sort(versionSort); }
    const skills=mergeSkills(baseSkills, candidate.skills ?? await readJson(path.join(overlayDir,'extra-skills.json'),{skills:[]}));
    if(skills.length>1000) fail('Too many Skills');
    const visibility=validateVisibility(await readJson(path.join(overlayDir,'visibility.json'),{schema:1,entries:[]}));
    return {plugins:[...map.values()],skills,visibility};
  }
  return {read,baseSkills,categories,baseline:base,overlayDir,marketDir};
}
export const isHidden=(state,kind,name)=>state.visibility.entries.some(e=>e.kind===kind && e.name===name && e.hidden);
export function toCatalog(state,{registryUrl,adminUrl,categories}) {
  const items=[];
  for(const [kind,rows] of [['plugin',state.plugins],['skill',state.skills]]) for(const item of rows) {
    if(isHidden(state,kind,item.name)) continue;
    items.push({kind,name:item.name,title:kind==='plugin'?(item.title.zh||item.title.en||item.name):item.title,description:kind==='plugin'?(item.description.zh||item.description.en||''):item.description,category:kind==='plugin'?item.metadata.category:item.category,recommended:kind==='plugin'&&Array.isArray(item.metadata.labels)&&item.metadata.labels.includes('recommended'),license:item.license||'',versions:item.versions.map(v=>{
      const w=v.warehouse??{};
      return {version:v.version,runtimeCondition:['local','service'].includes(w.runtimeCondition)?w.runtimeCondition:'unknown',publishTimestamp:v.publishTimestamp,architectures:w.architectures??[],requirements:w.requirements??(kind==='skill'?'通过客户端技能目录加载':'需要匹配的 Harness 客户端；旧版本的架构兼容性需核对'),clientBaseline:w.clientBaseline??v.engines?.dsh??'未声明',verification:object(w.verification)?{source:w.verification.source,summary:w.verification.summary,checkedAt:w.verification.checkedAt,clientBaseline:w.verification.clientBaseline,architectures:w.verification.architectures,checks:Array.isArray(w.verification.checks)?w.verification.checks.map(c=>({check:c.check,status:c.status})):[]}:publicEvidence(),sha256:v.sha256??w.sha256??null,preview:kind==='skill'?w.preview??'':'',changelog:text(w.changelog,4000)?w.changelog:'此版本未提供独立更新说明',downloadUrl:kind==='skill'?`/downloads/skills/${v.sha256}.tar.gz`:new URL(`/${item.name}/-/${w.archiveName??`${item.name.split('/').at(-1)}-${v.version}.tgz`}`,registryUrl).href};
    })});
  }
  return {schema:1,clientBaseline:CLIENT_BASELINE,registryUrl,adminUrl,categories:Object.fromEntries(Object.entries(categories).map(([k,v])=>[k,v.title.zh??k])),items};
}

// The client protocol is public too: never spread storage records into responses.
export function toHarnessIndex(state, store, registryUrl) {
  const languageMap = (value, fallback = '-') => {
    const out = {};
    for (const [k, v] of Object.entries(value ?? {})) {
      const tag = k.toLowerCase();
      if (/^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/.test(tag) && typeof v === 'string' && v.trim().length > 0) out[tag] = v;
    }
    if (!out.en) out.en = out.zh ?? Object.values(out)[0] ?? fallback;
    return out;
  };
  const visiblePlugins = state.plugins.filter(p => !isHidden(state, 'plugin', p.name));
  const activeCategoryIds = new Set([...Object.keys(store.baseline.metadata.categories), ...visiblePlugins.map(p => p.metadata.category)]);
  const definitions = (value, filterIds) => Object.fromEntries(Object.entries(value ?? {}).filter(([k, v]) => (!filterIds || filterIds.has(k)) && object(v) && object(v.title)).map(([k, v]) => [k, { title: languageMap(v.title, k) }]));
  return { format:store.baseline.format, title:languageMap(store.baseline.title, 'Harness Intranet Market'), description:languageMap(store.baseline.description, 'Harness intranet plugin catalog'),
    metadata:{categories:definitions(store.categories, activeCategoryIds),labels:{...definitions(store.baseline.metadata.labels),'admin-uploaded':{title:{en:'Administrator published',zh:'管理员发布'}}},sortKeys:{}},
    plugins:visiblePlugins.map(p=>({name:p.name,title:languageMap(p.title, p.name),description:languageMap(p.description, p.title?.zh || p.title?.en || p.name),
      metadata:{category:p.metadata.category,labels:Array.isArray(p.metadata.labels)?p.metadata.labels.filter(x=>typeof x==='string'&&x.trim()):[],keywords:Array.isArray(p.metadata.keywords)?p.metadata.keywords.filter(x=>typeof x==='string'&&x.trim()):[],sortKeys:{}},
      versions:p.versions.map(v=>({version:v.version,publishTimestamp:v.publishTimestamp,source:{type:'npm',registry:registryUrl},...(object(v.engines)?{engines:Object.fromEntries(Object.entries(v.engines).filter(([k,val])=>['dsh','node'].includes(k)&&typeof val==='string'&&val.trim()))}:{})}))})) };
}

export async function commitSkillArchive(filename, bytes, {published = false} = {}) {
  const temp = `${filename}.${randomUUID()}.tmp`;
  try {
    const file = await fs.open(temp, 'wx', 0o600);
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    if (digest(await readBytes(temp, bytes.length)) !== digest(bytes)) throw new Error('Skill temporary archive integrity mismatch');
    try { await fs.link(temp, filename); }
    catch(error) {
      if (error.code !== 'EEXIST') throw error;
      if (digest(await readBytes(filename, 64*1024*1024)) === digest(bytes)) return;
      if (published) throw new ApiError(409, 'UPLOAD_CHANGED', '已发布归档损坏，请管理员恢复原文件。');
      // Recover a leftover partial archive only when no published index owns it.
      await fs.unlink(filename);
      await fs.link(temp, filename);
    }
  } finally { await fs.unlink(temp).catch(error => { if(error.code!=='ENOENT') throw error; }); }
}
