window.__ModuleLoader__.load({
  id: '@local/dsh-remote-env',
  factory(require) {
    const React = require('react');
    const { createElement: h, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } = React;
    const ID = 'remote-env';
    const NS = 'dsh-remote-env';
    const REMOTE_TARGET = 'remote-env.workspace';
    const DIRECTORY_FLOWS = ['sidebar.workspaces.directoryFlow', 'conversation.hero.workspace.directoryFlow', 'workspace.picker.directoryFlow'];
    const WEB_DIRECTORY_PICKER = 'remote-web-control.directoryPicker';
    const GLOBE_PATH = 'M3.6 12h16.8M12 3.6c2.5 2.4 2.5 14.4 0 16.8M12 3.6c-2.5 2.4-2.5 14.4 0 16.8';
    const GLOBE_MASK = `url("data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="8.4"/><path d="${GLOBE_PATH}"/></svg>`,
    )}")`;
    const SIDEBAR_LIST = '[data-slot="sidebar.workspaces"] [data-sidebar-list-area]';
    const SIDEBAR_TREE = `${SIDEBAR_LIST} > div > [role="tree"]`;
    const WORKSPACE_ROW = '[role="treeitem"][data-row-key^="workspace:"]';
    const UNGROUPED_ROW = '[data-row-key="workspace:"]';
    const SIDEBAR_WIDE = 354; // List content width: about 370 px including sidebar gutters.
    const WORKSPACE_GAP = 4;
    const WORKSPACE_ROW_KEY = /^workspace:[A-Za-z0-9_-]+$/;
    const css = `
      .dre { color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 1.5; min-width: 0; }
      .dre__stack { display: grid; gap: 12px; min-width: 0; }
      .dre__row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; min-width: 0; }
      .dre__head { justify-content: space-between; align-items: flex-start; }
      .dre__card, .dre__empty { box-sizing: border-box; padding: 14px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; min-width: 0; }
      .dre__empty { color: var(--dsw-alias-label-secondary); }
      .dre__section { padding-top: 14px; border-top: 1px solid var(--dsw-alias-border-l2); }
      .dre__grid { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(min(170px, 100%), 1fr)); }
      .dre h2, .dre h3, .dre p, .dre fieldset { margin: 0; overflow-wrap: anywhere; }
      .dre h2 { font-size: 18px; font-weight: 600; }
      .dre h3 { font-size: 14px; font-weight: 600; }
      .dre fieldset { border: 0; padding: 0; min-inline-size: 0; }
      .dre__sub { color: var(--dsw-alias-label-secondary); font-size: 13px; }
      .dre__code, .dre__output { font-family: var(--dsh-font-family-terminal, ui-monospace), monospace; overflow-wrap: anywhere; }
      .dre__field { display: grid; gap: 4px; min-width: 0; }
      .dre__field input, .dre__field select { appearance: auto; box-sizing: border-box; min-width: 0; width: 100%; min-height: 34px; padding: 5px 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-base); color: inherit; font: inherit; }
      .dre__btn { min-height: 32px; box-sizing: border-box; padding: 4px 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-base); color: inherit; font: inherit; text-align: start; cursor: pointer; overflow-wrap: anywhere; max-width: 100%; }
      .dre__btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
      .dre__btn--primary { border-color: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-state-business-primary); font-weight: 600; }
      .dre__btn:disabled { cursor: default; opacity: .55; }
      .dre :focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
      .dre__notice { padding: 8px 10px; border-inline-start: 3px solid var(--dsw-alias-border-l2); }
      .dre__notice--warn { border-inline-start-color: var(--dsw-alias-state-warn-primary); }
      .dre__notice--error { border-inline-start-color: var(--dsw-alias-state-error-primary); }
      .dre__list { margin: 0; padding: 0; list-style: none; display: grid; gap: 4px; min-width: 0; }
      .dre__directories { max-block-size: min(240px, 30dvh); overflow: auto; padding: 3px; }
      .dre__directories .dre__btn { inline-size: 100%; }
      .dre__check { display: flex; align-items: baseline; gap: 8px; overflow-wrap: anywhere; }
      .dre__check input { flex: 0 0 auto; }
      .dre__output { box-sizing: border-box; margin: 0; padding: 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); block-size: clamp(120px, 28dvh, 300px); overflow: auto; white-space: pre-wrap; font-size: var(--dsh-terminal-font-size, 13px); unicode-bidi: plaintext; }
      .dre__line { flex: 1 1 220px; }
      .dre__size { width: 90px; }
      .dre.dre__dialog { box-sizing: border-box; inline-size: min(540px, calc(100% - 32px)); max-block-size: calc(100% - 2 * max(16px, var(--dsh-frame-overlay-top, 0px))); overflow: auto; overscroll-behavior: contain; padding: 20px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; background: var(--dsw-alias-bg-layer-2); }
      .dre.dre__dialog--terminal { inline-size: min(680px, calc(100% - 32px)); }
      .dre__dialog::backdrop { background: color-mix(in srgb, var(--dsw-alias-bg-base) 65%, transparent); }
      .dre__actions { justify-content: flex-end; }
      .dre__source .dre__btn { inline-size: 100%; }
      @media (pointer: coarse) {
        .dre__field input, .dre__field select { font-size: 16px; }
        .dre__dialog .dre__btn { min-height: 44px; }
      }
    `;
    const ambientCss = `
      .dre__badgeRow { display: flex; min-width: 0; padding: 0 2px 6px; }
      .dre__badge { display: inline-flex; align-items: baseline; flex-wrap: wrap; gap: 2px 8px; min-width: 0; max-width: 100%; padding: 3px 9px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 999px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
      .dre__badge strong { color: var(--dsw-alias-label-primary); font-weight: 600; overflow-wrap: anywhere; }
      .dre__badge code { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .dre__rowmark { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; color: var(--dsw-alias-label-tertiary); }
    `;

    const en = {
      settings: 'Remote environments',
      settingsIntro: 'Set up an SSH or WSL connection, then choose it from Add workspace in the sidebar or workspace picker.',
      permissionHint: 'Agent commands and edits follow the current conversation’s permissions. Full access with approvals off does not prompt before running a command.',
      refresh: 'Refresh', working: 'Working…', cancel: 'Cancel', back: 'Back', close: 'Close',
      emptyEnvironments: 'No remote connections yet.',
      noConnections: 'In Settings → Remote environments, add a WSL connection or verify an SSH host key first.',
      newEnvironment: 'Add connection', saveEnvironment: 'Save connection', environment: 'Connection',
      kind: 'Connection type', ssh: 'SSH', wsl: 'WSL', label: 'Connection name', host: 'Host name or IP address',
      port: 'Port', user: 'SSH username', identity: 'Private key path (optional)',
      identityHint: 'Use an absolute path on the DSH Host, or leave blank to use ssh-agent. Do not paste a private key or password here.',
      distribution: 'WSL distribution name', findDistributions: 'Find distributions', discovered: 'Installed distributions',
      useDistribution: 'Choose a distribution', noDistributions: 'No WSL distributions were found on the DSH Host.',
      remove: 'Remove', removeConnection: 'Remove connection', removeConnectionQuestion: 'Remove the saved connection “{name}”?',
      removeConnectionBlocked: 'Remove the workspaces using this connection before removing it.',
      test: 'Test connection', tested: 'Connection succeeded', failed: 'Connection failed', notTested: 'Not tested',
      testHome: 'Remote home: {path}', fingerprint: 'Pinned fingerprint: {fingerprint}',
      notTrusted: 'Host key not verified', scan: 'Find host keys', noKeys: 'No host keys were returned.',
      trustWarning: 'Compare a SHA256 fingerprint below with one from a trusted source, such as the server administrator or server console. A scan alone does not verify the server’s identity.',
      chooseFingerprint: 'Choose the key whose fingerprint matches',
      confirmCompared: 'I compared this fingerprint with a trusted source and it matches.', trust: 'Pin verified key',
      pinnedHint: 'If the host key changes, verify the change independently and create a new connection. The pinned key cannot be replaced here.',
      addWorkspace: 'Add workspace', addingWorkspace: 'Adding workspace…', chooseSource: 'Where is the workspace folder?',
      hostSource: 'DSH Host folder', remoteSource: 'SSH / WSL folder',
      hostFolder: 'Choose a folder on the DSH Host', remoteFolder: 'Choose an SSH or WSL folder',
      hostPath: 'DSH Host path', remotePath: 'Remote path', directoryHint: 'Enter a Linux absolute path or browse the remote home directory.',
      chooseConnection: 'Choose a connection', browse: 'Browse', home: 'Home directory', parent: 'Parent directory',
      currentPath: 'Browsing', folders: 'Folders', noDirectories: 'No subdirectories.',
      truncatedDirectories: 'Only some subdirectories are shown. Enter a full path to open a folder not listed here.',
      selectFolder: 'Select this folder', showHidden: 'Show hidden folders',
      newFolder: 'New folder', folderName: 'Folder name', createFolder: 'Create folder',
      openingPicker: 'Opening the folder picker…', readingFolders: 'Reading folders…',
      hostPickerUnavailable: 'This connection does not provide a DSH Host folder picker.',
      dialogUnavailable: 'This browser could not open the dialog.',
      remoteSession: 'Remote session', workspaceUnavailable: 'This remote workspace is no longer available.',
      localWorkspaces: 'Local workspaces', remoteWorkspaces: 'Remote workspaces', remoteWorkspaceBadge: 'Remote',
      error: 'Request failed: {message}', network: 'The Host did not return a usable response. Refresh before retrying a change.',
      auth: 'The Host refused access. Reopen your authenticated DSH page.', invalidResponse: 'The Host returned an unexpected response.',
      openTerminal: 'Open remote terminal', copyRemotePath: 'Copy remote path', copiedRemotePath: 'Remote path copied', copyFailed: 'Could not copy the remote path.',
      terminalTitle: 'Remote terminal · {name}', terminalWarn: 'This shell runs with your remote account’s permissions, independently of the conversation’s permissions.',
      terminalHint: 'This is a plain-text terminal. Send one line at a time; full-screen applications and terminal escape sequences are not supported.',
      startShell: 'Start shell', startingShell: 'Starting shell…', cancelStart: 'Cancel opening shell', closeShell: 'Close shell',
      shellStatusOpen: 'Shell is open', shellStatusClosed: 'Shell closed', shellStatusExited: 'Shell exited', shellExitedCode: 'Shell exited with code {code}',
      shellStatusError: 'Shell disconnected', shellCloseError: 'Could not confirm shell closure. The Host will expire an idle shell.',
      terminalOutput: 'Remote shell output', terminalLine: 'Shell input', sendLine: 'Send line', interrupt: 'Send Ctrl+C',
      cols: 'Columns', rows: 'Rows', resize: 'Resize', outputTruncated: 'Only recent terminal output is shown.',
    };
    const zh = {
      settings: '远程环境',
      settingsIntro: '配置 SSH 或 WSL 连接后，在侧边栏或工作区选择器中通过「添加工作区」选用该连接。',
      permissionHint: '智能体执行命令和编辑文件遵循当前对话权限；使用「完全权限」且关闭审批时，执行命令不会弹出确认。',
      refresh: '刷新', working: '正在处理…', cancel: '取消', back: '返回', close: '关闭',
      emptyEnvironments: '尚无远程连接。',
      noConnections: '请先在「设置 → 远程环境」添加 WSL 连接，或为 SSH 连接验证主机密钥。',
      newEnvironment: '添加连接', saveEnvironment: '保存连接', environment: '连接',
      kind: '连接类型', ssh: 'SSH', wsl: 'WSL', label: '连接名称', host: '主机名或 IP 地址',
      port: '端口', user: 'SSH 用户名', identity: '私钥文件路径（选填）',
      identityHint: '请输入 DSH 主机上的绝对路径，或留空以使用 ssh-agent。请勿在此粘贴私钥或密码。',
      distribution: 'WSL 发行版名称', findDistributions: '查找发行版', discovered: '已安装的发行版',
      useDistribution: '选择发行版', noDistributions: '未在 DSH 主机上找到 WSL 发行版。',
      remove: '移除', removeConnection: '移除连接', removeConnectionQuestion: '移除已保存的连接「{name}」？',
      removeConnectionBlocked: '请先移除使用此连接的工作区，再移除连接。',
      test: '测试连接', tested: '连接成功', failed: '连接失败', notTested: '尚未测试',
      testHome: '远程主目录：{path}', fingerprint: '已固定的指纹：{fingerprint}',
      notTrusted: '尚未验证主机密钥', scan: '查找主机密钥', noKeys: '未找到主机密钥。',
      trustWarning: '请将下方的 SHA256 指纹与可信来源（如服务器管理员或服务器控制台）提供的指纹核对。仅凭扫描结果无法确认服务器身份。',
      chooseFingerprint: '选择指纹确认匹配的密钥',
      confirmCompared: '我已与可信来源核对，确认此指纹一致。', trust: '固定已验证的密钥',
      pinnedHint: '若主机密钥变更，请通过独立的可信渠道核实后新建连接。此处不能替换已固定的密钥。',
      addWorkspace: '添加工作区', addingWorkspace: '正在添加工作区…', chooseSource: '工作区目录位于哪里？',
      hostSource: 'DSH 主机文件夹', remoteSource: 'SSH / WSL 目录',
      hostFolder: '选择 DSH 主机上的文件夹', remoteFolder: '选择 SSH 或 WSL 目录',
      hostPath: 'DSH 主机路径', remotePath: '远程路径', directoryHint: '输入 Linux 绝对路径，或浏览远程主目录。',
      chooseConnection: '选择连接', browse: '浏览', home: '主目录', parent: '上一级目录',
      currentPath: '正在浏览', folders: '文件夹', noDirectories: '没有子目录。',
      truncatedDirectories: '仅显示部分子目录。可输入完整路径打开未显示的目录。',
      selectFolder: '选择此目录', showHidden: '显示隐藏文件夹',
      newFolder: '新建文件夹', folderName: '文件夹名称', createFolder: '创建文件夹',
      openingPicker: '正在打开目录选择器…', readingFolders: '正在读取目录…',
      hostPickerUnavailable: '当前连接没有可用的 DSH 主机目录选择器。',
      dialogUnavailable: '当前浏览器无法打开此对话框。',
      remoteSession: '远程会话', workspaceUnavailable: '此远程工作区已不可用。',
      localWorkspaces: '本地工作区', remoteWorkspaces: '远程工作区', remoteWorkspaceBadge: '远程',
      error: '请求失败：{message}', network: '未收到可用的主机响应。请先刷新，再决定是否重试修改。',
      auth: '主机拒绝访问。请重新打开已登录的 DSH 页面。', invalidResponse: '主机返回了意外的响应。',
      openTerminal: '打开远程终端', copyRemotePath: '复制远程路径', copiedRemotePath: '已复制远程路径', copyFailed: '无法复制远程路径。',
      terminalTitle: '远程终端 · {name}', terminalWarn: '此 Shell 以您的远程账户权限运行，不受对话权限控制。',
      terminalHint: '这是纯文本终端。请逐行发送输入；不支持全屏应用或终端转义序列。',
      startShell: '启动 Shell', startingShell: '正在启动 Shell…', cancelStart: '取消启动 Shell', closeShell: '关闭 Shell',
      shellStatusOpen: 'Shell 已打开', shellStatusClosed: 'Shell 已关闭', shellStatusExited: 'Shell 已退出', shellExitedCode: 'Shell 已退出，退出码为 {code}',
      shellStatusError: 'Shell 已断开', shellCloseError: '无法确认 Shell 是否已关闭。主机会自动关闭空闲的 Shell。',
      terminalOutput: '远程 Shell 输出', terminalLine: 'Shell 输入', sendLine: '发送一行', interrupt: '发送 Ctrl+C',
      cols: '列数', rows: '行数', resize: '调整尺寸', outputTruncated: '仅显示最近的终端输出。',
    };

    class ControlError extends Error {
      constructor(localeKey, detail = '', code = '') {
        super(detail);
        this.localeKey = localeKey;
        this.code = code;
      }
    }

    async function rpc(action, fields = {}, { signal, keepalive = false } = {}) {
      let response;
      try {
        // The Desktop shell can supply the same authenticated web carrier that
        // Connection uses. A served Web page uses its own same-origin fetch.
        const carrier = globalThis.__DSH_TRANSPORT__;
        const path = 'api/dsh-remote-env/control';
        const init = {
          method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ...fields }), signal, keepalive,
        };
        response = typeof carrier?.fetch === 'function' ? await carrier.fetch(path, init) : await globalThis.fetch(path, init);
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new ControlError('network');
      }
      const reply = await response.json().catch(() => null);
      if (reply?.ok === false && typeof reply.error?.message === 'string') {
        throw new ControlError('error', reply.error.message, reply.error.code);
      }
      if (response.status === 401 || response.status === 403) throw new ControlError('auth');
      if (!response.ok) throw new ControlError('network');
      if (reply?.ok !== true) throw new ControlError('invalidResponse');
      return reply.value;
    }

    function createCatalog() {
      const lifetime = new AbortController();
      const listeners = new Set();
      let state = { data: null, owner: false, generation: 0, busy: false, error: null };
      let generation = new AbortController();
      let active = null;
      let wantsRefresh = false;
      function publish(patch) {
        if (lifetime.signal.aborted) return;
        state = { ...state, ...patch };
        for (const listener of listeners) listener();
      }
      async function change(action, fields) {
        if (active || lifetime.signal.aborted) return false;
        const token = generation;
        const signal = AbortSignal.any([token.signal, lifetime.signal]);
        active = token;
        publish({ busy: true, error: null });
        try {
          const data = await rpc(action, fields, { signal });
          if (signal.aborted) return false;
          if (!Array.isArray(data?.environments) || !Array.isArray(data?.workspaces)) throw new ControlError('invalidResponse');
          publish({ data, owner: true });
          return true;
        } catch (error) {
          if (!signal.aborted) publish(error.localeKey === 'auth' ? { data: null, owner: false, error } : { error });
          return false;
        } finally {
          if (active === token) {
            active = null;
            const refreshAgain = wantsRefresh;
            wantsRefresh = false;
            publish({ busy: false });
            if (refreshAgain) void refresh();
          }
        }
      }
      function refresh() {
        if (!active) return change('list');
        wantsRefresh = true;
      }
      function reset() {
        generation.abort();
        generation = new AbortController();
        active = null;
        wantsRefresh = false;
        // Keep the directory-flow registration during a transient reconnect:
        // otherwise its stock fallback would take over the same open request.
        // Clear all metadata and verify owner admission again on the new carrier.
        publish({ data: null, generation: state.generation + 1, busy: false, error: null });
        void refresh();
      }
      return {
        getSnapshot: () => state,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        change, refresh, reset,
        dispose() { lifetime.abort(); listeners.clear(); },
      };
    }

    // Ad-hoc reads are local to the screen that triggered them. An unmounted
    // screen must not apply a stale probe, browse result, or navigation.
    function useTask() {
      const current = useRef(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState(null);
      useEffect(() => () => { current.current?.abort(); current.current = null; }, []);
      async function run(task) {
        if (current.current) return;
        const controller = new AbortController();
        current.current = controller;
        setBusy(true);
        setError(null);
        try {
          await task(controller.signal);
        } catch (reason) {
          if (!controller.signal.aborted) setError(reason);
        } finally {
          if (current.current === controller) {
            current.current = null;
            setBusy(false);
          }
        }
      }
      return { busy, error, run, clear: () => setError(null) };
    }

    function Button({ children, primary = false, type = 'button', ...props }) {
      return h('button', { ...props, type, className: `dre__btn${primary ? ' dre__btn--primary' : ''}` }, children);
    }
    function Field({ label, children, extraClass = '' }) {
      return h('label', { className: `dre__field ${extraClass}` }, h('span', null, label), children);
    }
    function Notice({ children, tone, role }) {
      return h('p', { className: `dre__notice${tone ? ` dre__notice--${tone}` : ''}`, role }, children);
    }
    function errorMessage(t, error) {
      const code = error?.rpcError?.code ?? error?.code;
      const message = error?.rpcError?.message ?? (error?.message || String(error));
      return t(error?.localeKey || 'error', { message: code ? `${message} (${code})` : message });
    }
    function ErrorNotice({ t, error }) {
      return error ? h(Notice, { tone: 'error', role: 'alert' }, errorMessage(t, error)) : null;
    }
    function Confirm({ t, message, label, disabled, onConfirm, onCancel }) {
      return h('div', { className: 'dre__stack' },
        h(Notice, { tone: 'warn', role: 'alert' }, message),
        h('div', { className: 'dre__row' },
          h(Button, { disabled, onClick: onCancel }, t('cancel')),
          h(Button, { disabled, onClick: onConfirm, primary: true }, label)));
    }
    function Page({ children }) {
      return h('section', { className: 'dre dre__stack' }, h('style', null, css), children);
    }
    function RemoteIcon({ size = 16, active }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: active ? 1.9 : 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, focusable: false },
      h('rect', { x: 3.5, y: 4, width: 17, height: 12, rx: 2.5 }),
      h('path', { d: 'm7.5 8 2.5 2-2.5 2m5.5 0h3.5M9 20h6m-3-4v4' }));
    }
    function endpoint(environment) {
      if (environment.kind === 'wsl') return environment.distribution;
      const host = environment.host.includes(':') ? `[${environment.host.replace(/^\[|\]$/g, '')}]` : environment.host;
      return `${environment.user}@${host}:${environment.port ?? 22}`;
    }

    const initialConnection = { kind: 'ssh', label: '', host: '', port: '22', user: '', identityFile: '', distribution: '' };
    function EnvironmentForm({ t, catalog, disabled, onDone }) {
      const [draft, setDraft] = useState(initialConnection);
      const [distros, setDistros] = useState(null);
      const discovery = useTask();
      const set = (key, value) => setDraft(previous => ({ ...previous, [key]: value }));
      const input = (key, props = {}) => h('input', {
        value: draft[key], onChange: event => set(key, event.target.value), autoComplete: 'off', ...props,
      });
      async function save(event) {
        event.preventDefault();
        const label = draft.label.trim();
        const host = draft.host.trim();
        const user = draft.user.trim();
        const identityFile = draft.identityFile.trim();
        const distribution = draft.distribution.trim();
        const port = Number(draft.port);
        if (!label || (draft.kind === 'ssh' ? !host || !user || !Number.isInteger(port) || port < 1 || port > 65535 : !distribution)) return;
        const environment = draft.kind === 'ssh'
          ? { kind: 'ssh', label, host, port, user, ...(identityFile ? { identityFile } : {}) }
          : { kind: 'wsl', label, distribution };
        if (await catalog.change('saveEnvironment', { environment })) onDone();
      }
      function discover() {
        void discovery.run(async signal => {
          setDistros(null);
          const values = await rpc('distributions', {}, { signal });
          if (!Array.isArray(values) || !values.every(value => typeof value === 'string')) throw new ControlError('invalidResponse');
          if (!signal.aborted) setDistros(values);
        });
      }
      return h('form', { onSubmit: save, className: 'dre__card' },
        h('fieldset', { className: 'dre__stack', disabled: disabled || discovery.busy },
          h('div', { className: 'dre__grid' },
            h(Field, { label: t('label') }, input('label', { required: true, maxLength: 100 })),
            h(Field, { label: t('kind') }, h('select', { value: draft.kind, onChange: e => set('kind', e.target.value) },
              h('option', { value: 'ssh' }, t('ssh')), h('option', { value: 'wsl' }, t('wsl'))))),
          draft.kind === 'ssh' ? h(React.Fragment, null,
            h('div', { className: 'dre__grid' },
              h(Field, { label: t('host') }, input('host', { required: true, spellCheck: false })),
              h(Field, { label: t('port') }, input('port', { type: 'number', min: 1, max: 65535, step: 1, required: true })),
              h(Field, { label: t('user') }, input('user', { required: true, spellCheck: false }))),
            h(Field, { label: t('identity') }, input('identityFile', { spellCheck: false }), h('span', { className: 'dre__sub' }, t('identityHint'))))
            : h(React.Fragment, null,
              h(Field, { label: t('distribution') }, input('distribution', { required: true, spellCheck: false })),
              h('div', { className: 'dre__row' }, h(Button, { onClick: discover }, t('findDistributions'))),
              distros?.length ? h(Field, { label: t('discovered') }, h('select', {
                value: distros.includes(draft.distribution) ? draft.distribution : '', onChange: e => set('distribution', e.target.value),
              }, h('option', { value: '' }, t('useDistribution')), distros.map(name => h('option', { key: name }, name)))) : null,
              distros?.length === 0 ? h(Notice, { role: 'status' }, t('noDistributions')) : null,
              h(ErrorNotice, { t, error: discovery.error })),
          h('div', { className: 'dre__row' }, h(Button, { type: 'submit', primary: true,
            disabled: !draft.label.trim() || (draft.kind === 'ssh' ? !draft.host.trim() || !draft.user.trim() : !draft.distribution.trim()),
          }, t('saveEnvironment')), h(Button, { onClick: onDone }, t('cancel')))),
        discovery.busy ? h('div', { className: 'dre__sub', role: 'status' }, t('working')) : null);
    }

    function EnvironmentCard({ t, item, hasWorkspaces, catalog, busy }) {
      const [keys, setKeys] = useState(null);
      const [keyIndex, setKeyIndex] = useState(-1);
      const [compared, setCompared] = useState(false);
      const [tested, setTested] = useState(null);
      const [removing, setRemoving] = useState(false);
      const probe = useTask();
      const group = useId();
      const pinned = Boolean(item.fingerprint);
      const untrusted = item.kind === 'ssh' && !pinned;
      const disabled = busy || probe.busy;
      const chosen = keys?.[keyIndex];
      function resetScan() { setKeys(null); setKeyIndex(-1); setCompared(false); }
      function scan() {
        void probe.run(async signal => {
          resetScan();
          const result = await rpc('scanHost', { id: item.id }, { signal });
          if (!Array.isArray(result) || !result.every(key => typeof key?.key === 'string' && typeof key?.fingerprint === 'string')) {
            throw new ControlError('invalidResponse');
          }
          if (!signal.aborted) setKeys(result);
        });
      }
      function trust() {
        if (disabled || !chosen || !compared || !untrusted) return;
        resetScan();
        void catalog.change('trustHost', { id: item.id, key: chosen.key, fingerprint: chosen.fingerprint });
      }
      function test() {
        void probe.run(async signal => {
          setTested(null);
          try {
            const result = await rpc('test', { id: item.id }, { signal });
            if (!signal.aborted) setTested({ state: 'ok', home: result?.home });
          } catch (error) {
            if (!signal.aborted) setTested({ state: 'error' });
            throw error;
          }
        });
      }
      const status = tested ?? item.status;
      return h('article', { className: 'dre__card dre__stack' },
        h('div', { className: 'dre__row dre__head' },
          h('div', null, h('h3', null, item.label), h('p', { className: 'dre__sub dre__code', dir: 'ltr' }, endpoint(item))),
          h('span', { className: 'dre__sub' }, t(item.kind === 'ssh' ? 'ssh' : 'wsl'))),
        untrusted ? h(Notice, { tone: 'warn' }, t('notTrusted')) : h('p', { className: 'dre__sub', role: 'status' },
          t(status?.state === 'ok' ? 'tested' : status?.state === 'error' ? 'failed' : 'notTested'),
          typeof status?.home === 'string' ? ` · ${t('testHome', { path: status.home })}` : null,
          status?.message ? ` · ${status.message}${status.code ? ` (${status.code})` : ''}` : null),
        pinned ? h('div', null,
          h('p', { className: 'dre__code', dir: 'ltr' }, t('fingerprint', { fingerprint: item.fingerprint })),
          h('p', { className: 'dre__sub' }, t('pinnedHint'))) : null,
        h('div', { className: 'dre__row' },
          untrusted ? h(Button, { disabled, onClick: scan }, t('scan')) : h(Button, { disabled, onClick: test }, t('test')),
          h(Button, { disabled: disabled || hasWorkspaces || removing,
            title: hasWorkspaces ? t('removeConnectionBlocked') : undefined, onClick: () => setRemoving(true),
          }, t('removeConnection'))),
        hasWorkspaces ? h('p', { className: 'dre__sub' }, t('removeConnectionBlocked')) : null,
        probe.busy ? h('div', { className: 'dre__sub', role: 'status' }, t('working')) : null,
        h(ErrorNotice, { t, error: probe.error }),
        removing && !hasWorkspaces ? h(Confirm, { t, disabled, message: t('removeConnectionQuestion', { name: item.label }),
          label: t('remove'), onCancel: () => setRemoving(false),
          onConfirm: () => { setRemoving(false); void catalog.change('removeEnvironment', { id: item.id }); },
        }) : null,
        untrusted && keys?.length === 0 ? h(Notice, { tone: 'warn', role: 'status' }, t('noKeys')) : null,
        untrusted && keys?.length > 0 ? h('div', { className: 'dre__section dre__stack' },
          h(Notice, { tone: 'warn', role: 'alert' }, t('trustWarning')),
          h('fieldset', { className: 'dre__stack', disabled },
            h('legend', null, t('chooseFingerprint')),
            keys.map((key, index) => h('label', { className: 'dre__check', key: key.key },
              h('input', { type: 'radio', name: group, checked: keyIndex === index,
                onChange: () => { setKeyIndex(index); setCompared(false); },
              }), h('code', { className: 'dre__code', dir: 'ltr' }, `${key.type || 'SSH'} · ${key.fingerprint}`))),
            h('label', { className: 'dre__check' }, h('input', { type: 'checkbox', checked: compared,
              disabled: !chosen, onChange: e => setCompared(e.target.checked),
            }), t('confirmCompared')),
            h('div', { className: 'dre__row' },
              h(Button, { onClick: resetScan }, t('cancel')),
              h(Button, { disabled: !chosen || !compared, primary: true, onClick: trust }, t('trust'))))) : null);
    }

    function ConnectionSettings({ t, catalog, useCatalog }) {
      const { data, busy, error } = useCatalog(state => state);
      const [adding, setAdding] = useState(false);
      useEffect(() => { void catalog.refresh(); }, [catalog]);
      return h(Page, null,
        h('div', { className: 'dre__stack' }, h('h2', null, t('settings')),
          h('p', { className: 'dre__sub' }, t('settingsIntro')), h('p', { className: 'dre__sub' }, t('permissionHint'))),
        h('div', { className: 'dre__row' },
          h(Button, { onClick: () => void catalog.refresh(), disabled: busy }, t('refresh')),
          h(Button, { onClick: () => setAdding(true), disabled: busy || adding || !data, primary: true }, t('newEnvironment'))),
        busy ? h('div', { className: 'dre__sub', role: 'status' }, t('working')) : null,
        h(ErrorNotice, { t, error }),
        adding ? h(EnvironmentForm, { t, catalog, disabled: busy, onDone: () => setAdding(false) }) : null,
        data?.environments.length === 0 && !adding ? h('p', { className: 'dre__empty' }, t('emptyEnvironments')) : null,
        data?.environments.map(item => h(EnvironmentCard, { key: item.id, t, item, catalog, busy,
          hasWorkspaces: data.workspaces.some(workspace => workspace.environmentId === item.id),
        })));
    }

    // The browser owns modal focus and the top layer, even when a directory
    // flow lives inside the sidebar scroller or the empty conversation.
    function Dialog({ title, terminal, onDismiss, onUnavailable, children }) {
      const node = useRef(null);
      const unavailable = useRef(onUnavailable);
      unavailable.current = onUnavailable;
      const titleId = useId();
      useLayoutEffect(() => {
        const dialog = node.current;
        const previousFocus = dialog.ownerDocument.activeElement;
        try { dialog.showModal(); }
        catch { unavailable.current(); return; }
        return () => {
          const restore = dialog.contains(dialog.ownerDocument.activeElement);
          dialog.close();
          if (restore && previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
        };
      }, []);
      return h('dialog', {
        ref: node, className: `dre dre__dialog${terminal ? ' dre__dialog--terminal' : ''}`,
        role: 'dialog', 'aria-modal': true, 'aria-labelledby': titleId, 'data-window-drag-exclude': '',
        onKeyDown: event => { if (event.key === 'Escape') event.stopPropagation(); },
        onCancel: event => { event.preventDefault(); onDismiss(); },
      }, h('style', null, css), h('div', { className: 'dre__stack' }, h('h2', { id: titleId }, title), children));
    }

    function directoryItems(value, entries) {
      if (typeof value?.path !== 'string' || !value.path || !Array.isArray(entries) ||
          !entries.every(entry => typeof entry?.name === 'string' && typeof entry.path === 'string' && entry.path)) {
        throw new ControlError('invalidResponse');
      }
      return entries;
    }

    // Shared input and browse view. Remote paths can be submitted directly;
    // Host listing results must be adopted through the native owner.
    function FolderBrowser({ t, remote, list, createFolder, busy, onSelect, selectError, onEdit, onBack, onCancel }) {
      const [path, setPath] = useState('');
      const [view, setView] = useState(null);
      const [showHidden, setShowHidden] = useState(false);
      const [newName, setNewName] = useState(null);
      const input = useRef(null);
      const folders = useRef(null);
      const composing = useRef(false);
      const scan = useTask();
      const locked = busy || scan.busy;
      const displayed = view?.directories.filter(entry => showHidden || !entry.hidden) ?? [];
      function browse(target) {
        onEdit?.();
        if (target !== undefined) setPath(target);
        void scan.run(async signal => {
          const next = await list(target, signal);
          if (!next || signal.aborted) return;
          setView(next);
          setPath(next.path);
        });
      }
      useEffect(() => {
        let live = true;
        queueMicrotask(() => { if (live) browse(); });
        return () => { live = false; };
      }, []);
      const verified = view !== null && path === view.path;
      const canSelect = remote ? path.startsWith('/') : verified;
      const validName = typeof newName === 'string' && newName.trim() && !/[\\/]/.test(newName) && !['.', '..'].includes(newName.trim());
      function create() {
        if (!validName || locked || !verified) return;
        void scan.run(async signal => {
          const nextPath = await createFolder(view.path, newName.trim());
          if (signal.aborted) return;
          // The create was committed even if the following browse fails. Do
          // not offer to create it again; the typed path remains retryable.
          setNewName(null);
          setPath(nextPath);
          const next = await list(nextPath, signal);
          if (next && !signal.aborted) { setView(next); setPath(next.path); }
        });
      }
      return h(React.Fragment, null,
        h('form', { className: 'dre__row', onSubmit: event => {
          event.preventDefault();
          if (!locked && !composing.current) browse(path || undefined);
        } }, h(Field, { label: t(remote ? 'remotePath' : 'hostPath'), extraClass: 'dre__line' }, h('input', {
          ref: input, value: path, autoComplete: 'off', spellCheck: false, dir: 'ltr', disabled: busy,
          readOnly: scan.busy, onChange: event => { setPath(event.target.value); scan.clear(); onEdit?.(); },
          onCompositionStart: () => { composing.current = true; }, onCompositionEnd: () => { composing.current = false; },
        }), remote ? h('span', { className: 'dre__sub' }, t('directoryHint')) : null),
        h(Button, { type: 'submit', disabled: locked }, t('browse'))),
        h('div', { className: 'dre__row' },
          h(Button, { disabled: locked, onClick: () => browse() }, t('home')),
          h(Button, { disabled: locked || !view?.parent, onClick: () => { folders.current?.focus(); browse(view.parent); } }, t('parent')),
          createFolder ? h(Button, { disabled: locked || !verified, onClick: () => setNewName('') }, t('newFolder')) : null),
        newName !== null ? h('div', { className: 'dre__row' },
          h(Field, { label: t('folderName'), extraClass: 'dre__line' }, h('input', {
            value: newName, autoFocus: true, disabled: locked, onChange: event => setNewName(event.target.value),
            onKeyDown: event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); create(); } },
          })), h(Button, { disabled: !validName || !verified || locked, onClick: create }, t('createFolder')),
          h(Button, { disabled: locked, onClick: () => { setNewName(null); input.current?.focus(); } }, t('cancel'))) : null,
        view ? h(React.Fragment, null,
          h('p', { className: 'dre__sub' }, `${t('currentPath')}: `, h('code', { className: 'dre__code', dir: 'ltr' }, view.path)),
          h('div', { ref: folders, tabIndex: -1, 'aria-busy': scan.busy },
            displayed.length ? h('ul', { className: 'dre__list dre__directories', 'aria-label': t('folders') }, displayed.map(directory =>
              h('li', { key: directory.path }, h(Button, { disabled: locked, onClick: () => { folders.current?.focus(); browse(directory.path); } }, h('bdi', null, directory.name)))))
              : !scan.busy ? h('p', { className: 'dre__sub' }, t('noDirectories')) : null),
          view.truncated ? h(Notice, { tone: 'warn' }, t('truncatedDirectories')) : null,
          !remote ? h('label', { className: 'dre__check' }, h('input', { type: 'checkbox', checked: showHidden, disabled: locked,
            onChange: event => setShowHidden(event.target.checked) }), t('showHidden')) : null) : null,
        scan.busy ? h('p', { className: 'dre__sub', role: 'status' }, t('readingFolders')) : null,
        h(ErrorNotice, { t, error: scan.error ?? selectError }),
        h('div', { className: 'dre__row dre__actions' },
          h(Button, { disabled: busy, onClick: onBack }, t('back')),
          h(Button, { disabled: busy, onClick: onCancel }, t('cancel')),
          h(Button, { disabled: locked || !canSelect, onClick: () => onSelect(path), primary: true }, t('selectFolder'))));
    }

    function NativeHostPicker({ t, pick, onPicked, onCancel, onBack }) {
      const outcome = useRef(null);
      const callbacks = useRef({ onPicked, onCancel });
      callbacks.current = { onPicked, onCancel };
      const [error, setError] = useState(null);
      useEffect(() => {
        let live = true;
        outcome.current ??= Promise.resolve().then(pick);
        outcome.current.then(path => {
          if (!live) return;
          if (path == null) callbacks.current.onCancel();
          else if (typeof path === 'string' && path) callbacks.current.onPicked(path);
          else setError(new ControlError('invalidResponse'));
        }, reason => { if (live) setError(reason); });
        return () => { live = false; };
      }, [pick]);
      return h(React.Fragment, null, error ? h(ErrorNotice, { t, error }) : h('p', { role: 'status' }, t('openingPicker')),
        h('div', { className: 'dre__row dre__actions' }, h(Button, { onClick: onBack, disabled: !error }, t('back')),
          h(Button, { onClick: onCancel }, t('cancel'))));
    }

    function HostFolderSelection({ t, picker, webControl, busy, onPicked, onCancel, onBack }) {
      const [native, setNative] = useState(!webControl && !picker.list);
      async function list(path, signal) {
        if (!picker.list) throw new ControlError('hostPickerUnavailable');
        try {
          const value = await picker.list(path, signal);
          const directories = directoryItems(value, value?.entries);
          const parent = Array.isArray(value.crumbs) ? value.crumbs.at(-2)?.path : undefined;
          return { path: value.path, directories, parent, truncated: Boolean(value.truncated) };
        } catch (error) {
          if (!signal.aborted && error?.rpcError?.code === 'directory-picker/unavailable' &&
              error.rpcError.details?.capability === 'native') {
            if (webControl || !picker.pick) throw new ControlError('hostPickerUnavailable');
            setNative(true);
            return null;
          }
          throw error;
        }
      }
      return native && picker.pick
        ? h(NativeHostPicker, { t, pick: picker.pick, onPicked, onCancel, onBack })
        : h(FolderBrowser, { t, list, createFolder: picker.create, busy, onSelect: onPicked, onBack, onCancel });
    }

    function RemoteFolderSelection({ t, environment, busy, onSelect, onEdit, onBack, onCancel, selectError }) {
      async function list(path, signal) {
        const value = await rpc('browse', { id: environment.id, ...(path ? { path } : {}) }, { signal });
        const directories = directoryItems(value, value?.directories);
        const parent = value.path === '/' ? undefined : value.path.slice(0, value.path.lastIndexOf('/')) || '/';
        return { path: value.path, directories, parent, truncated: Boolean(value.truncated) };
      }
      return h(FolderBrowser, { t, remote: true, list, busy, onSelect, onEdit, onBack, onCancel, selectError });
    }

    function DirectoryChoice({ t, busy, onPicked, onCancel, onError, useCatalog, catalog, picker, webControl, renderFactorySlot }) {
      const { data, owner, busy: loading, error, generation } = useCatalog(state => state);
      const openedIn = useRef(generation).current;
      const isCurrent = () => catalog.getSnapshot().generation === openedIn;
      const environments = data?.environments.filter(item => item.kind === 'wsl' || item.fingerprint) ?? [];
      const [source, setSource] = useState('choose');
      const [environmentId, setEnvironmentId] = useState('');
      const selected = environments.find(item => item.id === environmentId) ?? (environments.length === 1 ? environments[0] : undefined);
      const outcome = useRef(false);
      const [reported, setReported] = useState(false);
      const commit = useTask();
      const locked = busy || reported || commit.busy;
      function report(callback, value) {
        if (outcome.current) return;
        outcome.current = true;
        setReported(true);
        callback(value);
      }
      const picked = path => { if (isCurrent()) report(onPicked, path); };
      const cancel = () => { if (!locked) report(onCancel); };
      const back = () => { if (!locked) { commit.clear(); setSource('choose'); } };
      const unsupported = () => report(onError, t('dialogUnavailable'));
      useEffect(() => { void catalog.refresh(); }, [catalog]);
      useLayoutEffect(() => {
        if (openedIn !== generation && !outcome.current) {
          outcome.current = true;
          onCancel();
        }
      }, [openedIn, generation, onCancel]);
      function add(path) {
        if (!selected || !owner || !isCurrent() || busy || outcome.current) return;
        void commit.run(async signal => {
          const result = await rpc('addWorkspace', { environmentId: selected.id, path }, { signal });
          if (signal.aborted || !isCurrent()) return;
          if (typeof result?.anchor !== 'string' || !result.anchor) throw new ControlError('invalidResponse');
          void catalog.refresh();
          picked(result.anchor);
        });
      }
      if (source === 'host') {
        const fallback = h(Dialog, { key: 'host', title: t('hostFolder'), onDismiss: cancel, onUnavailable: unsupported },
          h(HostFolderSelection, { t, picker, webControl, busy: locked, onPicked: picked, onCancel: cancel, onBack: back }),
          busy || reported ? h('p', { className: 'dre__sub', role: 'status' }, t('addingWorkspace')) : null);
        // The companion Web bridge can browse the DSH Host without ever
        // opening an OS-level folder chooser on an unattended desktop.
        return webControl && renderFactorySlot ? renderFactorySlot(WEB_DIRECTORY_PICKER, {
          open: true, busy: locked, onPicked: picked, onCancel: cancel, onError: message => report(onError, message),
        }, { fallback }) : fallback;
      }
      const choices = h(React.Fragment, null,
        h('p', { className: 'dre__sub' }, t('chooseSource')),
        h('div', { className: 'dre__stack dre__source' },
          h(Button, { autoFocus: true, onClick: () => setSource('host') }, t('hostSource')),
          h(Button, { onClick: () => setSource('remote') }, t('remoteSource'))),
        h('div', { className: 'dre__row dre__actions' }, h(Button, { onClick: cancel }, t('cancel'))));
      const directory = h(React.Fragment, null,
        environments.length ? h(Field, { label: t('environment') }, h('select', {
          value: selected?.id ?? '', onChange: event => { setEnvironmentId(event.target.value); commit.clear(); }, disabled: locked,
        }, h('option', { value: '', disabled: true }, t('chooseConnection')),
        environments.map(entry => h('option', { value: entry.id, key: entry.id }, `${entry.label} · ${t(entry.kind)} · ${endpoint(entry)}`))))
          : !loading && !error ? h(Notice, { tone: 'warn', role: 'status' }, t('noConnections')) : null,
        !selected && loading ? h('p', { className: 'dre__sub', role: 'status' }, t('working')) : null,
        !selected && error ? h('div', { className: 'dre__stack' }, h(ErrorNotice, { t, error }),
          h('div', null, h(Button, { disabled: loading, onClick: () => void catalog.refresh() }, t('refresh')))) : null,
        selected ? h(RemoteFolderSelection, { key: selected.id, t, environment: selected, busy: locked,
          onSelect: add, onBack: back, onCancel: cancel, onEdit: commit.clear, selectError: commit.error })
          : h('div', { className: 'dre__row dre__actions' }, h(Button, { onClick: back }, t('back')), h(Button, { onClick: cancel }, t('cancel'))),
        locked ? h('p', { className: 'dre__sub', role: 'status' }, t('addingWorkspace')) : null);
      return h(Dialog, { key: source, title: t(source === 'remote' ? 'remoteFolder' : 'addWorkspace'), onDismiss: cancel, onUnavailable: unsupported },
        source === 'remote' ? directory : choices);
    }

    function DirectoryFlow(props) {
      return props.open ? h(DirectoryChoice, props) : null;
    }

    function remoteCoordinate(cwd) {
      return typeof cwd === 'string'
        && (/(?:^|[\\/])<dsh-remote-env>(?:[\\/]|$)/i.test(cwd)
          || cwd === '/dev/null/dsh-remote-env' || cwd.startsWith('/dev/null/dsh-remote-env/'));
    }
    function remoteAnchorPath(cwd) {
      return typeof cwd === 'string' && /(?:^|[\\/])\.dsh-remote-env[\\/]workspaces[\\/][0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(cwd);
    }
    function remoteSession(sessionId, cwd) {
      return remoteCoordinate(cwd) || remoteAnchorPath(cwd) || (typeof sessionId === 'string' && sessionId.startsWith('remote-env-'));
    }
    function RemoteGlyph({ size = 13 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, focusable: false },
      h('circle', { cx: 12, cy: 12, r: 8.4 }), h('path', { d: GLOBE_PATH }));
    }
    function workspaceHeaders(row, root = '') {
      // The native HoverCard may wrap a header, but a nested workspace is not
      // a header of its parent group. Only classify the direct header here.
      return `${root}> ${row}, ${root}> span > ${row}`;
    }
    const workspaceGroup = row => `div:has(${workspaceHeaders(row)})`;
    const HEADER_QUERY = workspaceHeaders(WORKSPACE_ROW, ':scope ');
    const ANY_GROUP = workspaceGroup(WORKSPACE_ROW);
    const TWO_COLUMNS = `@container dre-workspaces (min-width: ${SIDEBAR_WIDE}px)`;

    function sidebarSelectors(keys) {
      const remote = `:is(${keys.map(key => `[data-row-key="${key}"]`).join(', ')})`;
      const remoteRow = `${WORKSPACE_ROW}${remote}`;
      const localRow = `${WORKSPACE_ROW}:not(${remote}, ${UNGROUPED_ROW})`;
      const mixed = prefix => `:has(${workspaceHeaders(localRow, prefix)}):has(${workspaceHeaders(remoteRow, prefix)})`;
      return {
        remoteRow,
        remoteGroup: workspaceGroup(remoteRow),
        ungrouped: workspaceGroup(`${WORKSPACE_ROW}${UNGROUPED_ROW}`),
        list: `${SIDEBAR_LIST}${mixed('> div > [role="tree"] > div ')}`,
        tree: `${SIDEBAR_TREE}${mixed('> div ')}`,
      };
    }

    function sidebarBadges({ remoteRow }, label) {
      const folder = `${SIDEBAR_TREE} ${remoteRow} > span:has(> svg[data-icon^="dsw-icon-folder-"])`;
      const title = `${folder} + span:has(> svg[data-icon="dsw-icon-triangle-right-fill-regular"]) + span:has(> span:only-child)`;
      return `
        @supports (mask: url("")) {
          @media (forced-colors: none) {
            ${folder} { position: relative; }
            ${folder} > svg { visibility: hidden; }
            ${folder}::before {
              content: ''; position: absolute; inset: 2px 0; background: currentColor;
              mask: ${GLOBE_MASK} center / contain no-repeat; pointer-events: none;
            }
          }
        }
        ${title} { flex-direction: row; gap: 4px; align-items: center; }
        ${title}::after {
          content: ${JSON.stringify(label)};
          flex: none; padding-inline: 5px; border-radius: 4px;
          background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent);
          color: var(--dsw-alias-label-primary);
          font-size: 10px; line-height: 16px; white-space: nowrap;
        }
      `;
    }

    function sidebarPartition({ list, tree, remoteGroup, ungrouped }, localLabel, remoteLabel) {
      return `
        @supports (reading-flow: grid-rows) {
          ${list} { container: dre-workspaces / inline-size; }
          ${tree} {
            display: grid; grid-template-columns: minmax(0, 1fr);
            gap: ${WORKSPACE_GAP}px; align-items: start; reading-flow: grid-rows;
          }
          ${tree} > ${ANY_GROUP} { min-inline-size: 0; margin-block-start: 0; }
          ${tree}::before, ${tree}::after {
            padding: 4px var(--dsh-sidebar-row-padding, 12px);
            color: var(--dsw-alias-label-secondary);
            line-height: 16px; font-size: 11px; font-weight: 600;
          }
          ${tree}::before { content: ${JSON.stringify(localLabel)}; order: -1; }
          ${tree}::after {
            content: ${JSON.stringify(remoteLabel)}; order: 1;
            margin-block-start: 6px; padding-block-start: 8px;
            border-block-start: 1px solid var(--dsw-alias-border-l2);
          }
          ${tree} > ${remoteGroup} { order: 2; }
          ${tree} > ${ungrouped} { order: 3; }
          ${TWO_COLUMNS} {
            ${tree} {
              --dre-sidebar-two-columns: 1;
              grid-template-columns: repeat(2, minmax(0, 1fr));
              grid-auto-flow: row dense; column-gap: 12px;
            }
            ${tree}::before { grid-area: 1 / 1; }
            ${tree}::after { grid-area: 1 / 2; margin-block-start: 0; padding-block-start: 4px; border-block-start: 0; }
            ${tree} > ${ANY_GROUP} { grid-column: 1; }
            ${tree} > ${remoteGroup} { grid-column: 2; }
            ${tree} > ${ungrouped} { grid-column: 1 / -1; }
          }
        }
      `;
    }

    function observeSidebarColumns(layout, geometry, { tree }, remoteKeys) {
      const frame = layout.closest('[data-shell-overlay]')?.parentElement;
      const sidebar = frame?.querySelector('[data-slot="sidebar"]');
      const view = layout.ownerDocument.defaultView;
      if (!sidebar || !view?.ResizeObserver || !view.MutationObserver) return;
      let frameId = null, dragSource = null;
      let observed = new Set();
      const resize = new view.ResizeObserver(schedule);
      const changes = new view.MutationObserver(schedule);
      function cssForColumns(current, targets) {
        if (!current || view.getComputedStyle(current).getPropertyValue('--dre-sidebar-two-columns').trim() !== '1') return '';
        const offsets = [0, 0];
        const rules = [];
        for (const group of current.children) {
          const key = group.querySelector(HEADER_QUERY)?.getAttribute('data-row-key');
          if (!key || !WORKSPACE_ROW_KEY.test(key)) continue;
          targets.add(group);
          const column = remoteKeys.has(key) ? 1 : 0;
          rules.push(`& > ${workspaceGroup(`${WORKSPACE_ROW}[data-row-key="${key}"]`)} { grid-row: 2; margin-block-start: ${offsets[column]}px; }`);
          // A group's border box omits its margin and any FLIP transforms on
          // the rows within it. The other column has its own height budget.
          offsets[column] += group.offsetHeight + WORKSPACE_GAP;
        }
        return rules.length ? `${TWO_COLUMNS} { ${tree} { ${rules.join('\n')} } }` : '';
      }
      function measure() {
        frameId = null;
        if (dragSource && !sidebar.contains(dragSource)) dragSource = null;
        // During workspace reordering show the native order, so the stock
        // insertion markers and drop targets agree. Do not handle the drop.
        layout.media = geometry.media = dragSource ? 'not all' : '';
        if (dragSource) return;
        const list = sidebar.querySelector(SIDEBAR_LIST);
        const targets = new Set(list ? [list] : []);
        const css = cssForColumns(sidebar.querySelector(tree), targets);
        if (geometry.textContent !== css) geometry.textContent = css;
        for (const el of observed) if (!targets.has(el)) resize.unobserve(el);
        for (const el of targets) {
          if (!observed.has(el)) resize.observe(el, { box: el === list ? 'content-box' : 'border-box' });
        }
        observed = targets;
      }
      function schedule() {
        if (frameId === null) frameId = view.requestAnimationFrame(measure);
      }
      const start = event => {
        const row = event.target?.closest?.(WORKSPACE_ROW);
        if (!row?.matches('[draggable="true"]') || !row.closest(SIDEBAR_TREE)) return;
        dragSource = row;
        schedule();
      };
      const end = () => { if (dragSource) { dragSource = null; schedule(); } };
      changes.observe(sidebar, { childList: true, subtree: true });
      sidebar.addEventListener('dragstart', start, true);
      view.addEventListener('dragend', end, true);
      view.addEventListener('drop', end, true);
      measure();
      return () => {
        changes.disconnect(); resize.disconnect();
        if (frameId !== null) view.cancelAnimationFrame(frameId);
        sidebar.removeEventListener('dragstart', start, true);
        view.removeEventListener('dragend', end, true);
        view.removeEventListener('drop', end, true);
        layout.media = geometry.media = '';
        geometry.textContent = '';
      };
    }

    // Only a stylesheet in this slot is ours. The WorkspaceBrowser keeps its
    // DOM, tree expansion, native sort order, scroll port, and all row actions.
    function RemoteWorkspaceSidebarStyles({ t, useWorkspaces, useCatalog }) {
      const remotes = useCatalog(state => state.data?.workspaces);
      const native = useWorkspaces(state => state.items);
      const layout = useRef(null), geometry = useRef(null);
      const byId = new Map(remotes?.map(item => [item.nativeWorkspaceId, item.anchor]));
      const keyList = native.flatMap(({ workspaceId, path }) => {
        const key = `workspace:${workspaceId}`;
        return WORKSPACE_ROW_KEY.test(key) && byId.has(workspaceId) && byId.get(workspaceId) === path ? [key] : [];
      }).sort().join(',');
      useLayoutEffect(() => {
        if (!keyList || !layout.current || !geometry.current) return;
        const keys = keyList.split(',');
        return observeSidebarColumns(layout.current, geometry.current, sidebarSelectors(keys), new Set(keys));
      }, [keyList]);
      if (!keyList) return null;
      const selectors = sidebarSelectors(keyList.split(','));
      return h(React.Fragment, null,
        h('style', null, sidebarBadges(selectors, t('remoteWorkspaceBadge'))),
        h('style', { ref: layout }, sidebarPartition(selectors, t('localWorkspaces'), t('remoteWorkspaces'))),
        h('style', { ref: geometry }));
    }

    function RemoteSessionMark({ t, sessionId, useSessions }) {
      const cwd = useSessions(state => state.byId[sessionId]?.cwd);
      if (!remoteSession(sessionId, cwd)) return null;
      return h('span', { className: 'dre__rowmark', title: t('remoteSession') }, h('style', null, ambientCss), h(RemoteGlyph));
    }

    // Legacy coordinate Sessions have no native workspace. Keep the stock
    // composer alive for them without replacing the Hero or its picker.
    function RemoteSessionChip({ t, sessionId, useSessions, useSession, useCatalog, useWorkspaces, activate }) {
      const cwd = useSessions(state => state.byId[sessionId]?.cwd);
      const openState = useSession(snapshot => snapshot.openState);
      const blank = useSession(snapshot => snapshot.blank);
      const data = useCatalog(state => state.data);
      const workspace = data?.workspaces.find(item => item.anchor === cwd || item.sessions?.some(session => session.id === sessionId));
      const title = useWorkspaces(snapshot => snapshot.items.find(item => item.workspaceId === workspace?.nativeWorkspaceId)?.title);
      const connection = workspace ? data.environments.find(item => item.id === workspace.environmentId) : undefined;
      const legacy = remoteCoordinate(cwd);
      useEffect(() => {
        if (legacy && openState === 'open' && blank) activate();
      }, [legacy, openState, blank, activate]);
      if ((!workspace && !remoteSession(sessionId, cwd)) || openState !== 'open') return null;
      const description = connection ? `${t(connection.kind)} · ${connection.label}` : t('remoteSession');
      return h('div', { className: 'dre__badgeRow' }, h('style', null, ambientCss),
        h('span', { className: 'dre__badge', title: workspace?.path ?? description },
          h(RemoteGlyph), h('strong', null, title ?? workspace?.title ?? t('remoteSession')),
          workspace ? h('span', null, description) : data ? h('span', null, t('workspaceUnavailable')) : null,
          workspace ? h('code', { className: 'dre__code', dir: 'ltr' }, workspace.path) : null));
    }

    const OUTPUT_LIMIT = 64 * 1024;
    const EMPTY_TERMINAL = { phase: 'idle', text: '', clipped: false, exitCode: undefined, error: null };
    const TERMINAL_STATES = new Set(['open', 'exited', 'closed', 'error']);

    // A plain text viewer: discard escape sequences even across chunk boundaries.
    function consoleFilter() {
      let state = 'text';
      let ignored = 0;
      return {
        push(text, reset) {
          if (reset) { state = 'text'; ignored = 0; }
          let result = '';
          for (const char of text) {
            const code = char.codePointAt(0);
            if (state === 'string' || state === 'stringEscape') {
              if (code === 7 || code === 0x9c || (state === 'stringEscape' && char === '\\')) state = 'text';
              else if (code === 10 || ++ignored > 4096) { state = 'text'; if (code === 10) result += '\n'; }
              else state = code === 0x1b ? 'stringEscape' : 'string';
              continue;
            }
            if (code === 0x1b) { state = 'escape'; continue; }
            if (state === 'escape') {
              if (char === '[') state = 'csi';
              else if (']PX^_'.includes(char)) { state = 'string'; ignored = 0; }
              else state = code >= 0x20 && code <= 0x2f ? 'escapeEnd' : 'text';
              continue;
            }
            if (state === 'escapeEnd' && code >= 0x20 && code <= 0x2f) continue;
            if (state === 'escapeEnd') { state = 'text'; continue; }
            if (state === 'csi') {
              if (code >= 0x20 && code <= 0x3f) continue;
              state = 'text';
              if (code >= 0x40 && code <= 0x7e) continue;
            }
            if (code === 0x9b) { state = 'csi'; continue; }
            if (code === 0x90 || code === 0x98 || code === 0x9d || code === 0x9e || code === 0x9f) {
              state = 'string'; ignored = 0; continue;
            }
            if (code === 9 || code === 10 || (code >= 0x20 && (code < 0x7f || code > 0x9f))) result += char;
          }
          return result;
        },
      };
    }

    function stopPolling(lease) {
      clearTimeout(lease.timer);
      lease.abort.abort();
    }
    function closeRemote(terminalId) {
      // A short keepalive POST also allows best-effort delivery on pagehide.
      return rpc('terminalClose', { terminalId }, { keepalive: true });
    }
    function terminalFailure(error) {
      if (typeof error === 'string' && error) return new ControlError('error', error);
      if (typeof error?.message === 'string') return new ControlError('error', error.message, error.code);
      return null;
    }

    function RemoteTerminal({ t, workspace }) {
      const [view, setView] = useState(EMPTY_TERMINAL);
      const [line, setLine] = useState('');
      const [cols, setCols] = useState('80');
      const [rows, setRows] = useState('24');
      const [writing, setWriting] = useState(false);
      const [ioError, setIoError] = useState(null);
      const current = useRef(null);
      const mounted = useRef(false);
      const output = useRef(null);
      const follow = useRef(true);
      const hintId = useId();

      const abandon = useCallback(() => {
        const lease = current.current;
        current.current = null;
        if (!lease) return;
        stopPolling(lease);
        if (lease.id) void closeRemote(lease.id).catch(() => {});
      }, []);
      useEffect(() => {
        mounted.current = true;
        function pagehide() {
          abandon();
          setWriting(false);
          setLine('');
          setView(previous => ({ ...previous, phase: 'closed' }));
        }
        window.addEventListener('pagehide', pagehide);
        return () => {
          mounted.current = false;
          window.removeEventListener('pagehide', pagehide);
          abandon();
        };
      }, [abandon]);
      useEffect(() => {
        if (follow.current && output.current) output.current.scrollTop = output.current.scrollHeight;
      }, [view.text]);

      async function poll(lease) {
        try {
          const result = await rpc('terminalRead', { terminalId: lease.id, offset: lease.offset }, { signal: lease.abort.signal });
          if (current.current !== lease) return;
          if (!TERMINAL_STATES.has(result?.state) || typeof result.text !== 'string' || !Number.isSafeInteger(result.next) ||
            result.next < lease.offset || (result.text && result.next === lease.offset)) throw new ControlError('invalidResponse');
          lease.offset = result.next;
          lease.open = result.state === 'open';
          const drained = !lease.open && !result.text;
          const phase = lease.open ? 'open' : drained ? result.state : 'draining';
          const text = lease.filter.push(result.text, result.truncated);
          const error = drained ? terminalFailure(result.error) : null;
          setView(previous => {
            const total = `${result.truncated ? '' : previous.text}${text}`;
            const nextText = total.length > OUTPUT_LIMIT ? total.slice(-OUTPUT_LIMIT).replace(/^[\udc00-\udfff]/, '') : total;
            const clipped = previous.clipped || Boolean(result.truncated) || total.length > OUTPUT_LIMIT;
            if (previous.phase === phase && previous.text === nextText && previous.clipped === clipped) return previous;
            return { phase, text: nextText, clipped, exitCode: result.exitCode, error };
          });
          if (drained) {
            current.current = null;
            stopPolling(lease);
            setWriting(false);
            setLine('');
          } else {
            lease.timer = setTimeout(() => { void poll(lease); }, lease.open ? (result.text ? 200 : 450) : 0);
          }
        } catch (error) {
          if (current.current !== lease) return;
          abandon();
          setWriting(false);
          setLine('');
          setView(previous => ({ ...previous, phase: 'error', error }));
        }
      }

      const size = { cols: Number(cols), rows: Number(rows) };
      const validSize = Number.isInteger(size.cols) && size.cols >= 1 && size.cols <= 500 &&
        Number.isInteger(size.rows) && size.rows >= 1 && size.rows <= 300;
      async function start() {
        if (current.current || !validSize) return;
        const lease = { id: null, offset: 0, open: false, timer: null, working: false, abort: new AbortController(), filter: consoleFilter() };
        current.current = lease;
        follow.current = true;
        setView({ ...EMPTY_TERMINAL, phase: 'opening' });
        setLine('');
        setIoError(null);
        try {
          // Preserve the response on local cancellation so we can close a late handle.
          const result = await rpc('terminalOpen', { id: workspace.id, ...size });
          if (typeof result?.terminalId !== 'string' || !result.terminalId) throw new ControlError('invalidResponse');
          lease.id = result.terminalId;
          if (current.current !== lease) { void closeRemote(lease.id).catch(() => {}); return; }
          lease.open = true;
          setView({ ...EMPTY_TERMINAL, phase: 'open' });
          void poll(lease);
        } catch (error) {
          if (current.current !== lease) return;
          abandon();
          setView({ ...EMPTY_TERMINAL, phase: 'error', error });
        }
      }

      async function stop() {
        const lease = current.current;
        if (!lease) return;
        current.current = null;
        stopPolling(lease);
        setWriting(false);
        setLine('');
        setIoError(null);
        setView(previous => ({ ...previous, phase: lease.id ? 'closing' : 'closed' }));
        if (!lease.id) return;
        let failed = false;
        try { await closeRemote(lease.id); }
        catch (error) { failed = error.code !== 'TERMINAL_NOT_FOUND'; }
        if (mounted.current) setView(previous => previous.phase === 'closing' ? {
          ...previous, phase: failed ? 'error' : 'closed', error: failed ? new ControlError('shellCloseError') : null,
        } : previous);
      }

      async function control(action, fields) {
        const lease = current.current;
        if (!lease?.open || lease.working) return;
        lease.working = true;
        setWriting(true);
        setIoError(null);
        try {
          await rpc(action, { terminalId: lease.id, ...fields }, { signal: lease.abort.signal });
        } catch (error) {
          if (current.current === lease) setIoError(error);
        } finally {
          lease.working = false;
          if (current.current === lease) setWriting(false);
        }
      }

      function send(event) {
        event.preventDefault();
        if (!current.current?.open || current.current.working) return;
        const data = `${line}\n`;
        setLine('');
        void control('terminalWrite', { data });
      }
      function interrupt(event) {
        if (event.key.toLowerCase() !== 'c' || !event.ctrlKey || event.altKey || event.shiftKey || event.metaKey ||
          event.currentTarget.selectionStart !== event.currentTarget.selectionEnd || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        void control('terminalWrite', { data: '\x03' });
      }

      const phase = view.phase;
      const open = phase === 'open';
      const active = open || phase === 'opening' || phase === 'draining';
      const label = phase === 'opening' ? 'startingShell' : phase === 'closing' || phase === 'draining' ? 'working'
        : open ? 'shellStatusOpen' : phase === 'exited' ? (Number.isInteger(view.exitCode) ? 'shellExitedCode' : 'shellStatusExited')
          : phase === 'closed' ? 'shellStatusClosed' : phase === 'error' ? 'shellStatusError' : null;
      return h('section', { className: 'dre__section dre__stack', 'aria-label': t('terminalTitle', { name: workspace.title }) },
        h('h3', null, t('terminalTitle', { name: workspace.title })),
        h(Notice, { tone: 'warn' }, t('terminalWarn')),
        h('p', { className: 'dre__sub', id: hintId }, t('terminalHint')),
        h('div', { className: 'dre__row' }, active
          ? h(Button, { onClick: stop }, t(phase === 'opening' ? 'cancelStart' : 'closeShell'))
          : h(Button, { onClick: start, primary: true, disabled: phase === 'closing' || !validSize }, t('startShell')),
        label ? h('span', { role: 'status' }, t(label, { code: view.exitCode })) : null),
        h(ErrorNotice, { t, error: view.error }), h(ErrorNotice, { t, error: ioError }),
        h('form', { className: 'dre__row', onSubmit: event => {
          event.preventDefault();
          if (open && validSize) void control('terminalResize', size);
        } },
        h(Field, { label: t('cols'), extraClass: 'dre__size' }, h('input', { type: 'number', min: 1, max: 500, step: 1,
          value: cols, onChange: e => setCols(e.target.value), required: true, disabled: phase === 'opening' || phase === 'closing',
        })),
        h(Field, { label: t('rows'), extraClass: 'dre__size' }, h('input', { type: 'number', min: 1, max: 300, step: 1,
          value: rows, onChange: e => setRows(e.target.value), required: true, disabled: phase === 'opening' || phase === 'closing',
        })),
        h(Button, { type: 'submit', disabled: !open || !validSize || writing }, t('resize'))),
        view.clipped ? h(Notice, { tone: 'warn', role: 'status' }, t('outputTruncated')) : null,
        h('pre', { className: 'dre__output', ref: output, dir: 'ltr', role: 'region', tabIndex: 0,
          'aria-label': t('terminalOutput'), onScroll: event => {
            const node = event.currentTarget;
            follow.current = node.scrollHeight - node.clientHeight - node.scrollTop < 16;
          },
        }, view.text),
        h('form', { className: 'dre__row', onSubmit: send },
          h(Field, { label: t('terminalLine'), extraClass: 'dre__line' }, h('input', { value: line, dir: 'ltr',
            onChange: event => setLine(event.target.value), onKeyDown: interrupt, autoComplete: 'off', autoCapitalize: 'off',
            spellCheck: false, maxLength: 4096, disabled: !open, 'aria-describedby': hintId,
          })),
          h(Button, { type: 'submit', disabled: !open || writing, primary: true }, t('sendLine')),
          h(Button, { disabled: !open || writing, onClick: () => void control('terminalWrite', { data: '\x03' }) }, t('interrupt'))));
    }

    function createTerminalSelection() {
      const listeners = new Set();
      let target = null;
      return {
        getSnapshot: () => target,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        set(value) {
          if (value === target) return;
          target = value;
          for (const listener of listeners) listener();
        },
      };
    }

    function WorkspaceTerminalOverlay({ t, useTerminal, useWorkspaces, useCatalog, closeTerminal }) {
      const target = useTerminal(value => value);
      const workspace = useCatalog(state => target && state.data?.workspaces.find(item => item.id === target.remoteId &&
        item.nativeWorkspaceId === target.workspaceId && item.anchor === target.path));
      const connection = useCatalog(state => workspace && state.data?.environments.find(item => item.id === workspace.environmentId));
      const native = useWorkspaces(state => target && state.items.find(item => item.workspaceId === target.workspaceId && item.path === target.path));
      if (!workspace || !native) return null;
      return h(Dialog, { key: workspace.id, title: t('terminalTitle', { name: native.title }), terminal: true,
        onDismiss: closeTerminal, onUnavailable: () => closeTerminal(t('dialogUnavailable')) },
        h('p', { className: 'dre__sub' }, connection ? `${t(connection.kind)} · ${connection.label} · ` : null,
          h('code', { className: 'dre__code', dir: 'ltr' }, workspace.path)),
        h(RemoteTerminal, { t, workspace: { ...workspace, title: native.title } }),
        h('div', { className: 'dre__row dre__actions' }, h(Button, { onClick: closeTerminal }, t('close'))));
    }

    return {
      inject: ['slots', 'locale', 'uiWorkspace', 'workspaces', 'remoteAccess'],
      apply(ctx) {
        const catalog = createCatalog();
        const terminal = createTerminalSelection();
        const hooks = { catalog };
        const nativeWorkspaces = ctx.workspaces.list;
        ctx.effect(() => () => catalog.dispose(), `${NS}: catalog`);
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), `${NS}: locale`);
        const translate = ctx.locale.bind(NS);
        const register = (name, options, component) => ctx.slots.inject(name, () => ctx.slots.register({ name, ...options }, component));
        function workspaceFor(target) {
          if (!target?.workspaceId || !target.path) return undefined;
          const native = nativeWorkspaces.getSnapshot().items.find(item => item.workspaceId === target.workspaceId && item.path === target.path);
          const state = catalog.getSnapshot();
          if (!native || !state.owner) return undefined;
          const remote = state.data?.workspaces.find(item => item.nativeWorkspaceId === native.workspaceId && item.anchor === native.path);
          return remote && (target.remoteId === undefined || remote.id === target.remoteId) ? remote : undefined;
        }
        function stillAvailable() {
          const target = terminal.getSnapshot();
          if (target && !workspaceFor(target)) terminal.set(null);
        }
        ctx.effect(() => catalog.subscribe(stillAvailable), `${NS}: terminal catalog lifetime`);
        // Only group identity or title changes require another metadata read.
        // Session activity, membership and order in the native feed do not.
        let nativeRows = new Map();
        ctx.effect(() => nativeWorkspaces.subscribe(() => {
          stillAvailable();
          const next = new Map(nativeWorkspaces.getSnapshot().items.map(item => [item.workspaceId, item.title]));
          if (next.size === nativeRows.size && [...next].every(([id, title]) => nativeRows.get(id) === title)) return;
          nativeRows = next;
          void catalog.refresh();
        }), `${NS}: native workspaces`);
        ctx.on('connection/reset', catalog.reset);
        void catalog.refresh();

        register('settings.section', { id: ID, order: 180, label: () => translate('settings'), locale: NS,
          inject: () => ({ hooks, catalog }),
        }, ConnectionSettings);
        register('settings.section.icon', { id: ID }, RemoteIcon);
        register('sidebar.session.row.leading', { id: ID, order: 5, locale: NS }, RemoteSessionMark);
        register('shell.overlay', { id: `${ID}-sidebar-styles`, locale: NS, inject: () => ({ hooks }) }, RemoteWorkspaceSidebarStyles);

        // The captured native row is rechecked both when rendering the menu
        // and on selection; a different selection or deleted row cannot send
        // terminal input to a different workspace.
        ctx.inject(['contextMenus'], scope => {
          const menus = scope.contextMenus;
          const closeTerminal = error => {
            terminal.set(null);
            if (typeof error === 'string') menus.notify(error, false);
          };
          scope.slots.inject('shell.overlay', () => scope.slots.register({
            name: 'shell.overlay', id: `${ID}-terminal`, locale: NS,
            inject: () => ({ hooks: { ...hooks, terminal }, closeTerminal }),
          }, WorkspaceTerminalOverlay));
          scope.slots.inject('contextMenu.icon', function* () {
            yield scope.slots.register({ name: 'contextMenu.icon', key: `${ID}.terminal` }, RemoteIcon);
            yield scope.slots.register({ name: 'contextMenu.icon', key: `${ID}.remotePath` }, RemoteGlyph);
          });
          scope.effect(() => menus.register({
            id: `${ID}.workspace`, target: 'workspace', order: 250,
            observe: () => [catalog, nativeWorkspaces, scope.locale],
            resolve({ workspaceId, path }) {
              const target = { workspaceId, path };
              const remote = workspaceFor(target);
              if (!remote) return [];
              const captured = { ...target, remoteId: remote.id };
              const requireWorkspace = () => {
                const current = workspaceFor(captured);
                if (!current) throw new ControlError('workspaceUnavailable');
                return current;
              };
              return [{ id: 'terminal', label: translate('openTerminal'), icon: { key: `${ID}.terminal` },
                failureLabel: translate('workspaceUnavailable'), run: () => { requireWorkspace(); terminal.set(captured); },
              }, { id: 'copyRemotePath', label: translate('copyRemotePath'), icon: { key: `${ID}.remotePath` },
                failureLabel: translate('copyFailed'), run: async () => {
                  const current = workspaceFor(captured);
                  if (!current) { menus.notify(translate('workspaceUnavailable'), false); return; }
                  await navigator.clipboard.writeText(current.path);
                  menus.notify(translate('copiedRemotePath'), true);
                },
              }];
            },
          }), `${NS}: workspace menu`);
          scope.effect(() => () => terminal.set(null), `${NS}: terminal selection lifetime`);
        });

        const remoteTarget = { dispose: null };
        function ensureRemoteTarget() {
          if (remoteTarget.dispose !== null) return;
          const conversation = ctx.get('uiConversation');
          if (!conversation?.views?.register) return;
          try {
            const dispose = conversation.views.register({
              target: REMOTE_TARGET,
              create: () => ({ empty: true, replace: () => true, apply: () => true }),
              isActive: () => true,
            });
            remoteTarget.dispose = dispose;
            ctx.effect(() => () => {
              if (remoteTarget.dispose !== dispose) return;
              remoteTarget.dispose = null;
              dispose();
            }, `${NS}: remote conversation target`);
          } catch (error) {
            console.warn('[dsh-remote-env] remote conversation target unavailable', error);
          }
        }
        function activateRemote(sessionId) {
          const conversation = ctx.get('uiConversation');
          if (!conversation?.binding) return;
          ensureRemoteTarget();
          try { conversation.binding(sessionId).activate(REMOTE_TARGET); }
          catch { /* The binding can end while the chip's effect is settling. */ }
        }
        register('conversation.input.dock', { id: ID, order: -10, locale: NS,
          inject: sessionId => ({ hooks, activate: () => activateRemote(sessionId) }),
        }, RemoteSessionChip);

        // The three native owners all expect a single directory interaction.
        // A lower priority number wins over both stock and the Web companion.
        // Never occupy the seats for callers without owner/catalog access.
        const webControl = window.__DSH_REMOTE_WEB__ === true;
        const bridge = webControl ? undefined : window.__DSH_DIRECTORY_PICKER__;
        const picker = {
          pick: webControl ? undefined : () => typeof bridge?.pick === 'function' ? bridge.pick() : ctx.uiWorkspace.pickDirectory(),
          list: typeof ctx.uiWorkspace.listDirectory === 'function' ? (path, signal) => ctx.uiWorkspace.listDirectory(path, signal) : undefined,
          create: typeof ctx.uiWorkspace.createDirectory === 'function' ? (path, name) => ctx.uiWorkspace.createDirectory(path, name) : undefined,
        };
        ctx.remoteAccess.whenAccess('workspace/create', () => {
          let disposeFlows = null;
          function sync() {
            const { owner } = catalog.getSnapshot();
            if (owner && disposeFlows === null) {
              disposeFlows = ctx.slots.inject(DIRECTORY_FLOWS[0], () =>
                ctx.slots.inject(DIRECTORY_FLOWS[1], () =>
                  ctx.slots.inject(DIRECTORY_FLOWS[2], function* () {
                    for (const name of DIRECTORY_FLOWS) yield ctx.slots.register({
                      name, priority: -2, locale: NS, inject: () => ({ hooks, catalog, picker, webControl }),
                    }, DirectoryFlow);
                  })));
            } else if (!owner && disposeFlows !== null) {
              void disposeFlows();
              disposeFlows = null;
            }
          }
          const stop = catalog.subscribe(sync);
          sync();
          return () => { stop(); void disposeFlows?.(); };
        });
      },
    };
  },
});
