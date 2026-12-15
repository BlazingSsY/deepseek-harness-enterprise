'use strict';

(function initLoginPage() {
  const formTitle = document.getElementById('form-title');
  const formSubtitle = document.getElementById('form-subtitle');
  const form = document.getElementById('login-form');
  const changePasswordForm = document.getElementById('change-password-form');
  const oldPasswordInput = document.getElementById('old-password-input');
  const newPasswordInput = document.getElementById('new-password-input');
  const confirmPasswordInput = document.getElementById('confirm-password-input');
  const changePasswordBtn = document.getElementById('change-password-btn');
  const changePasswordBtnText = document.getElementById('change-password-btn-text');
  const cancelChangePasswordBtn = document.getElementById('cancel-change-password-btn');
  const companySelect = document.getElementById('company-select');
  const refreshCompaniesBtn = document.getElementById('refresh-companies-btn');
  const usernameInput = document.getElementById('username-input');
  const passwordInput = document.getElementById('password-input');
  const togglePasswordBtn = document.getElementById('toggle-password-btn');
  const rememberCheckbox = document.getElementById('remember-checkbox');
  const toggleServerBtn = document.getElementById('toggle-server-btn');
  const serverBox = document.getElementById('server-box');
  const serverUrlInput = document.getElementById('server-url-input');
  const applyServerBtn = document.getElementById('apply-server-btn');
  const currentServerDisplay = document.getElementById('current-server-display');
  const submitBtn = document.getElementById('submit-btn');
  const submitBtnText = document.getElementById('submit-btn-text');
  const noticeBanner = document.getElementById('notice-banner');
  const errorBanner = document.getElementById('error-banner');
  const metaVersion = document.getElementById('meta-version');
  const metaCa = document.getElementById('meta-ca');
  const metaMode = document.getElementById('meta-mode');
  const brandLogo = document.getElementById('brand-logo');
  const brandLogoFallback = document.getElementById('brand-logo-fallback');

  let preferredCompanyId = '';
  let isSubmitting = false;

  function showError(msg) {
    if (!msg) {
      errorBanner.textContent = '';
      errorBanner.classList.add('hidden');
      return;
    }
    errorBanner.textContent = msg;
    errorBanner.classList.remove('hidden');
  }

  function showNotice(msg) {
    if (!msg) {
      noticeBanner.textContent = '';
      noticeBanner.classList.add('hidden');
      return;
    }
    noticeBanner.textContent = msg;
    noticeBanner.classList.remove('hidden');
  }

  function setLoading(loading, label) {
    isSubmitting = loading;
    submitBtn.disabled = loading;
    submitBtnText.textContent = label || (loading ? '正在安全登录并启动工作区...' : '安全登录并进入工作区');
  }

  function setChangePasswordLoading(loading, label) {
    isSubmitting = loading;
    changePasswordBtn.disabled = loading;
    changePasswordBtnText.textContent =
      label || (loading ? '正在修改密码并进入工作区...' : '确认修改并进入工作区');
  }

  function switchToPasswordChangeMode(username, initialPassword) {
    form.classList.add('hidden');
    changePasswordForm.classList.remove('hidden');
    formTitle.textContent = '首次登录请修改初始密码';
    formSubtitle.textContent = `账号 ${username} 需要设置新密码后方可激活工作区`;
    oldPasswordInput.value = initialPassword || '';
    newPasswordInput.value = '';
    confirmPasswordInput.value = '';
    showError('');
    showNotice('为保障企业账号安全，请先修改您的初始密码。');
    newPasswordInput.focus();
  }

  function switchToLoginMode() {
    changePasswordForm.classList.add('hidden');
    form.classList.remove('hidden');
    formTitle.textContent = '企业账号登录';
    formSubtitle.textContent = '请使用企业分配的工号或账号登录工作区';
    oldPasswordInput.value = '';
    newPasswordInput.value = '';
    confirmPasswordInput.value = '';
    passwordInput.value = '';
    showNotice('');
    showError('');
    passwordInput.focus();
  }

  function renderCompanies(companies) {
    companySelect.innerHTML = '';
    if (!Array.isArray(companies) || companies.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '默认单位（无需选择或未配置单位）';
      companySelect.appendChild(opt);
      return;
    }

    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = '请选择所属单位';
    companySelect.appendChild(placeholder);

    let matched = false;
    companies.forEach((company) => {
      const opt = document.createElement('option');
      opt.value = company.id || '';
      opt.textContent = company.name || company.code || company.id || '未命名单位';
      if (preferredCompanyId && opt.value === preferredCompanyId) {
        opt.selected = true;
        matched = true;
      }
      companySelect.appendChild(opt);
    });

    if (!matched && companies.length === 1) {
      companySelect.value = companies[0].id || '';
    }
  }

  async function loadCompanies(overrideServerUrl) {
    companySelect.disabled = true;
    companySelect.innerHTML = '<option value="">正在连接服务器获取单位...</option>';
    const result = await window.win7Client.fetchCompanies(
      overrideServerUrl ? { serverUrl: overrideServerUrl } : {},
    );
    companySelect.disabled = false;

    if (result && result.serverUrl) {
      currentServerDisplay.textContent = result.serverUrl;
      serverUrlInput.value = result.serverUrl;
    }

    if (result && result.ok) {
      showError('');
      renderCompanies(result.companies);
    } else {
      companySelect.innerHTML = '<option value="">获取单位失败，请点击右上角刷新</option>';
      showError((result && result.error) || '无法连接到企业服务器');
    }
  }

  togglePasswordBtn.addEventListener('click', () => {
    const isPassword = passwordInput.type === 'password';
    passwordInput.type = isPassword ? 'text' : 'password';
    togglePasswordBtn.textContent = isPassword ? '隐藏' : '显示';
  });

  toggleServerBtn.addEventListener('click', () => {
    serverBox.classList.toggle('hidden');
  });

  refreshCompaniesBtn.addEventListener('click', () => {
    loadCompanies(serverUrlInput.value.trim());
  });

  applyServerBtn.addEventListener('click', async () => {
    const nextUrl = serverUrlInput.value.trim();
    if (!nextUrl) return;
    const res = await window.win7Client.updateServerUrl(nextUrl);
    if (!res || !res.ok) {
      showError((res && res.error) || '服务器地址不合法');
      return;
    }
    if (res.serverUrl) {
      currentServerDisplay.textContent = res.serverUrl;
      serverUrlInput.value = res.serverUrl;
    }
    await loadCompanies(nextUrl);
  });

  cancelChangePasswordBtn.addEventListener('click', async () => {
    if (isSubmitting) return;
    await window.win7Client.cancelPasswordChange();
    switchToLoginMode();
  });

  changePasswordForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (isSubmitting) return;

    const oldPassword = oldPasswordInput.value;
    const newPassword = newPasswordInput.value;
    const confirmPassword = confirmPasswordInput.value;

    if (!oldPassword) {
      showError('请输入当前 / 初始密码');
      oldPasswordInput.focus();
      return;
    }
    if (!newPassword || newPassword.length < 8) {
      showError('新密码长度不能少于 8 位');
      newPasswordInput.focus();
      return;
    }
    if (newPassword !== confirmPassword) {
      showError('两次输入的新密码不一致');
      confirmPasswordInput.focus();
      return;
    }
    if (newPassword === oldPassword) {
      showError('新密码不能与初始密码相同');
      newPasswordInput.focus();
      return;
    }

    showError('');
    setChangePasswordLoading(true, '正在修改密码并激活工作区...');
    try {
      const result = await window.win7Client.changePassword({ oldPassword, newPassword });
      if (!result || !result.ok) {
        showError((result && result.error) || '修改密码失败，请重试');
        setChangePasswordLoading(false);
        return;
      }
      setChangePasswordLoading(true, '修改成功，正在进入工作区...');
    } catch (err) {
      showError((err && err.message) || '修改密码过程发生异常');
      setChangePasswordLoading(false);
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (isSubmitting) return;

    const username = usernameInput.value.trim();
    const password = passwordInput.value;
    const companyId = companySelect.value;
    const rememberUsername = rememberCheckbox.checked;
    const serverUrl = serverUrlInput.value.trim();

    if (!username) {
      showError('请输入账号或工号');
      usernameInput.focus();
      return;
    }
    if (!password) {
      showError('请输入登录密码');
      passwordInput.focus();
      return;
    }

    showError('');
    setLoading(true, '正在验证身份并启动企业工作区...');

    try {
      const result = await window.win7Client.login({
        username,
        password,
        companyId,
        rememberUsername,
        serverUrl,
      });
      if (!result || !result.ok) {
        showError((result && result.error) || '登录失败，请检查凭据或网络连接');
        setLoading(false);
        return;
      }
      if (result.mustChangePassword) {
        setLoading(false);
        switchToPasswordChangeMode(result.username || username, password);
        return;
      }
      setLoading(true, '登录成功，正在进入工作区...');
    } catch (err) {
      showError((err && err.message) || '登录过程发生异常');
      setLoading(false);
    }
  });

  async function bootstrap() {
    const info = await window.win7Client.getBootstrap();
    if (!info) return;

    metaVersion.textContent = `版本 v${info.appVersion} (Electron ${info.electronVersion})`;

    if (info.hasEmbeddedCa) {
      metaCa.textContent = '内嵌企业 CA 已就绪';
      metaCa.classList.add('ok');
    } else {
      metaCa.textContent = '未检测到内置 CA';
      metaCa.classList.add('warn');
    }

    if (info.isPortable) {
      metaMode.classList.remove('hidden');
    }

    if (info.logoDataUrl) {
      brandLogo.src = info.logoDataUrl;
      brandLogo.classList.remove('hidden');
      brandLogoFallback.classList.add('hidden');
    }

    currentServerDisplay.textContent = info.serverUrl || 'https://harness.jz';
    serverUrlInput.value = info.serverUrl || 'https://harness.jz';

    rememberCheckbox.checked = Boolean(info.rememberUsername);
    if (info.rememberUsername && info.username) {
      usernameInput.value = info.username;
    }
    preferredCompanyId = info.companyId || '';

    if (info.notice) {
      showNotice(info.notice);
    }

    await loadCompanies();
    if (usernameInput.value) {
      passwordInput.focus();
    } else {
      usernameInput.focus();
    }
  }

  bootstrap().catch((err) => {
    showError((err && err.message) || '初始化登录界面失败');
  });
})();
