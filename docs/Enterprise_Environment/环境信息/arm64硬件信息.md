# 本机硬件与软件信息报告

> - 采集时间：2026-11-18 16:25 CST（Asia/Shanghai）
> - 主机名：`[已脱敏]`

---

## 一、系统概览

| 项目 | 信息 |
|------|------|
| 操作系统 | 银河麒麟桌面操作系统 V10 (SP1)（Kylin Linux Desktop V10 SP1） |
| 系统版本 ID | `v10`（KYLIN_RELEASE_ID: 2403） |
| 发行版代号 | `kylin` / `V10SP1` |
| 内核版本 | `5.10.97-14-pangux`（#14-KYLINOS SMP PREEMPT，2024-05-17 构建） |
| 架构 | `aarch64`（ARM 64 位） |
| 硬件平台 | HUAWEI QingYun W515x-B091（华为擎云 W515x） |
| 厂商 | HUAWEI |
| 桌面环境 | UKUI |
| 会话类型 | Wayland（`ukui-wayland`） |
| 机器 ID | `[已脱敏]` |
| 虚拟化检测 | `none`（未检测到虚拟化） |
| 系统运行时间 | 27 天 12 分钟 |
| 系统负载 | 13.74 / 13.56 / 13.43（1 / 5 / 15 分钟） |

---

## 二、CPU 处理器

| 项目 | 信息 |
|------|------|
| 型号名称 | **HUAWEI Kirin 9000C**（华为麒麟 9000C） |
| 架构 | `aarch64`（支持 32-bit / 64-bit 运行模式） |
| 厂商 ID | ARM |
| 逻辑 CPU 数 | 12 |
| 在线 CPU 列表 | 0-11 |
| 每个核的线程数 | 1 |
| 每个座的核数 | 2 |
| 座（Socket）数 | 3 |
| 步进 | `r1p1` |
| 字节序 | Little Endian |
| 最大频率 | 2487.0000 MHz |
| 最小频率 | 418.0000 MHz |
| BogoMIPS | 3.84 |

### CPU 拓扑（三簇设计）

| CPU | Socket | Core | 在线 | 最大 MHz | 最小 MHz |
|-----|--------|------|------|----------|----------|
| 0 | 0 | 0 | 是 | 1530.0 | 418.0 |
| 1 | 0 | 1 | 是 | 1530.0 | 418.0 |
| 2 | 0 | 2 | 是 | 1530.0 | 418.0 |
| 3 | 0 | 3 | 是 | 1530.0 | 418.0 |
| 4 | 1 | 4 | 是 | 2150.0 | 418.0 |
| 5 | 1 | 4 | 是 | 2150.0 | 418.0 |
| 6 | 1 | 5 | 是 | 2150.0 | 418.0 |
| 7 | 1 | 5 | 是 | 2150.0 | 418.0 |
| 8 | 1 | 6 | 是 | 2150.0 | 418.0 |
| 9 | 1 | 6 | 是 | 2150.0 | 418.0 |
| 10 | 2 | 7 | 是 | 2487.0 | 1239.0 |
| 11 | 2 | 7 | 是 | 2487.0 | 1239.0 |

> 说明：Kirin 9000C 为三簇（1+3+4 大中小核）设计，此处按 3 个 Socket 分组显示，分别为低/中/高频三簇。

### CPU 指令集特性（flags）

```
fp asimd evtstrm aes pmull sha1 sha2 crc32 atomics fphp asimdhp cpuid
asimdrdm jscvt fcma lrcpc dcpop sha3 sm3 sm4 asimddp sha512 sve asimdfhm
dit ilrcpc flagm ssbs sb dcpodp flagm2 frint svei8mm i8mm
```

### 安全漏洞缓解状态

| 漏洞 | 状态 |
|------|------|
| Itlb multihit | Not affected |
| L1tf | Not affected |
| Mds | Not affected |
| Meltdown | Not affected |
| Mmio stale data | Not affected |
| Retbleed | Not affected |
| Spec store bypass | Mitigation（Speculative Store Bypass disabled via prctl） |
| Spectre v1 | Mitigation（__user pointer sanitization） |
| Spectre v2 | Not affected |
| Srbds | Not affected |
| Tsx async abort | Not affected |

---

## 三、内存（Memory）

| 项目 | 大小 |
|------|------|
| 物理内存总计 | 15,873,784 kB（约 15 GiB） |
| 空闲 | 113,116 kB |
| 可用 | 5,624,612 kB（约 5.4 GiB） |
| 缓冲/缓存 | 5.6 GiB |
| 交换分区总计 | 21,094,392 kB（约 20 GiB） |
| 交换分区空闲 | 18,360,472 kB（约 17 GiB） |

> 当前内存使用率较高（已用约 9.4 GiB），可用约 5.4 GiB。

---

## 四、存储设备（磁盘）

### 块设备一览

| 设备 | 大小 | 类型 | 文件系统 | 挂载点 | 型号 |
|------|------|------|----------|--------|------|
| sda | 4M | disk | - | - | [已脱敏] |
| sdb | 4M | disk | - | - | [已脱敏] |
| sdc | 480M | disk | - | - | [已脱敏] |
| sdd | 476.2G | disk | - | - | [已脱敏] |
| sde | 931.5G | disk | ext4 | /data | 西数（型号已脱敏） |
| zram0 | 2G | disk | - | [SWAP] | - |

### 主要分区

| 分区 | 大小 | 文件系统 | 挂载点 |
|------|------|----------|--------|
| sdd1 | 512M | vfat | /boot/efi |
| sdd2 | 2G | ext4 | /boot |
| sdd3 | 355.6G | ext4 | / |
| sdd4 | 100G | ext4 | - |
| sdd5 | 18.2G | swap | [SWAP] |
| sde1 | 931.5G | ext4 | /data |

### 磁盘使用情况

| 文件系统 | 类型 | 容量 | 已用 | 可用 | 使用率 | 挂载点 |
|----------|------|------|------|------|--------|--------|
| /dev/sdd3 | ext4 | 349G | 25G | 307G | 8% | / |
| /dev/sdd2 | ext4 | 2.0G | 167M | 1.7G | 10% | /boot |
| /dev/sdd1 | vfat | 511M | 75M | 437M | 15% | /boot/efi |
| /dev/sde1 | ext4 | 916G | 74G | 797G | 9% | /data |

---

## 五、显卡与显示（GPU / Display）

### 显示输出

| 项目 | 信息 |
|------|------|
| 显示器接口 | HDMI-A-1（主显示） |
| 分辨率 | 1920×1080 @ 59.96Hz |
| 物理尺寸 | 530mm × 300mm |
| DRM 设备 | `dpu_drm`（card0，含 HDMI-A-1 / VGA-1 输出，renderD128） |

### OpenGL / 渲染

| 项目 | 信息 |
|------|------|
| 渲染器 | **llvmpipe**（LLVM 11.0.0，128 bits）—— 软件渲染 |
| 厂商 | VMware, Inc. |
| 硬件加速 | **否**（Accelerated: no） |
| 视频内存 | 15501MB |
| OpenGL 版本 | 3.3 (Core Profile) Mesa 20.0.8 |
| GLSL 版本 | 3.30 |
| 最高 GLES 版本 | 3.1 |

### Mesa 相关软件包

| 软件包 | 版本 |
|--------|------|
| libgl1-mesa-dri | 20.0.8-0kylin3k23.14 |
| libglx-mesa0 | 20.0.8-0kylin3k23.14 |
| mesa-utils | 8.4.0-1build1 |
| mesa-va-drivers | 20.0.8-0kylin3k23.14 |
| mesa-vdpau-drivers | 20.0.8-0kylin3k23.14 |
| mesa-vulkan-drivers | 20.0.8-0kylin3k23.14 |

> 说明：当前显示环境使用 **llvmpipe 软件渲染**（无硬件加速）。这与 DSH 客户端诊断中出现的图形相关异常可能存在关联。

---

## 六、网络设备

### 网络接口

| 接口 | 状态 | 地址 |
|------|------|------|
| lo | UNKNOWN | 127.0.0.1/8, ::1/128 |
| enP1p1s0 | UP | [已脱敏] |
| enxf0fac78cc179 | DOWN | - |
| dummy0 / ip_vti0 / ip6_vti0 / sit0 / ip6tnl0 | DOWN | - |

### 有线网卡（PCI）

- **Intel I210 Gigabit Fiber Network Connection**（千兆光纤网卡，PCI 0001:01:00.0）
  - 链路速度：1000 Mb/s，全双工
  - 链路状态：已连接

### 网络配置

| 项目 | 信息 |
|------|------|
| IP 地址 | [已脱敏] |
| 默认网关 | [已脱敏]（经 enP1p1s0） |
| 网段 | [已脱敏] |

### USB 外设

| 设备 | ID | 描述 |
|------|-----|------|
| Realtek RTL8153 | 0bda:8153 | 千兆以太网适配器 |
| Realtek USB3.2 Hub | 0bda:0411 | USB3.2 集线器 |
| Realtek USB2.1 Hub | 0bda:5411 | USB2.1 集线器 |
| Proton Electronic mToken | 055c:f603 | GM3000C（U 盾/加密令牌） |
| HUAWEI USB Wired Keyboard | 12d1:109b | 华为 USB 有线键盘 |
| HUAWEI USB Optical Mouse | 12d1:10a2 | 华为 USB 光电鼠标 |

### PCI 设备

| 设备 | 描述 |
|------|------|
| 0000:00:00.0 | Huawei PCI bridge（Device 36b0） |
| 0000:01:00.0 | ASMedia ASM1064 SATA 控制器 |
| 0001:00:00.0 | Huawei PCI bridge（Device 36b1） |
| 0001:01:00.0 | Intel I210 千兆光纤网卡 |

---

## 七、软件环境

### 开发工具链

| 工具 | 版本 |
|------|------|
| Python | 3.8.10 |
| GCC | 9.3.0（Kylin 9.3.0-10kylin5k0.5） |
| Node.js | v22.23.2 |
| Bash | 5.0.17(1)-release (aarch64-unknown-linux-gnu) |
| Java | 未安装 |
| strace | 未安装 |
| gdb | 已安装 |

### 内核软件包

| 软件包 | 版本 |
|--------|------|
| linux-image-5.10.97-14-pangux | 5.10.97-14.14 |
| linux-headers-5.10.97-14-pangux | 5.10.97-14.14 |
| linux-image-5.4.18-5-pangux | 5.4.18-5.update |
| linux-image-pangux | 5.10.97.14.14 |

### 已加载内核模块

```
sm4_ce / sm4_generic（SM4 国密加密）
sm3_ce / sm3_generic（SM3 国密哈希）
igb（Intel 千兆网卡驱动）
lp / parport（打印并行口）
```

### 系统信息

| 项目 | 信息 |
|------|------|
| 已安装软件包总数 | 1992 个（dpkg） |
| 包管理器架构 | arm64 |
| 系统语言 | zh_CN.UTF-8 |
| 时区 | Asia/Shanghai |
| 安全子系统 | SELinux: Disabled；AppArmor: 未启用 |
| 安全框架 | `security=kysec`（麒麟安全子系统） |
| 登录用户 | `[已脱敏]` |

### 内核启动参数（/proc/cmdline）

```
arm64.nobf16 androidboot.slot_suffix=_a mntn_switch=... reboot_reason=AP_S_COLDBOOT
exception_subtype=no tz_uefi_enable=1 dma_zone_only=true swiotlb=2
allow_file_spec_access=true spec_info=6 normal_reset_type=COLDBOOT
initrd=\EFI\BOOT\initrd.img-5.10.97-14-pangux
root=UUID=[已脱敏] ro quiet splash loglevel=0
resume=UUID=[已脱敏] usbcore.autosuspend=-1 security=kysec
```

---

## 八、关键结论与备注

1. **硬件平台**：华为擎云 W515x（HUAWEI QingYun W515x-B091），搭载 **麒麟 9000C**（ARM aarch64，12 核三簇），15 GiB 内存，西数 1TB 数据盘 + 华为 476GB 系统盘。
2. **操作系统**：银河麒麟桌面操作系统 V10 SP1，内核 `5.10.97-14-pangux`，UKUI 桌面，Wayland 会话。
3. **图形环境**：当前使用 **llvmpipe 软件渲染**（无 GPU 硬件加速），OpenGL 3.3 / Mesa 20.0.8。
4. **网络**：Intel I210 千兆光纤网卡，当前 IP `[已脱敏]`，网关 `[已脱敏]`。
5. **安全**：SELinux 关闭，AppArmor 未启用，使用麒麟 `kysec` 安全框架。
6. **关联提示**：本机图形环境为软件渲染（llvmpipe），且系统负载较高（约 13.7），这些因素可能与 DSH 客户端图形/性能相关异常有关。

---

*报告由系统信息采集脚本生成，数据来源于 `/proc`、`lscpu`、`lsblk`、`lspci`、`lsusb`、`glxinfo`、`ip` 等系统工具。*