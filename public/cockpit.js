// cockpit.js — Dedicated Project Cockpit Window Logic
(function () {
  let currentPath = '';
  let currentProject = null;
  let activePortList = [];
  let isServerRunning = false;
  let sseSource = null;

  // DOM Elements
  const projectName = document.getElementById('projectName');
  const projectPath = document.getElementById('projectPath');
  const projectOsBadge = document.getElementById('projectOsBadge');
  const projectTypeBadge = document.getElementById('projectTypeBadge');
  const btnCopyPath = document.getElementById('btnCopyPath');

  const btnVscode = document.getElementById('btnVscode');
  const btnTerminal = document.getElementById('btnTerminal');
  const btnExplorer = document.getElementById('btnExplorer');

  const scriptSelect = document.getElementById('scriptSelect');
  const scriptCwdBadge = document.getElementById('scriptCwdBadge');
  const scriptCwdText = document.getElementById('scriptCwdText');
  const btnStartServer = document.getElementById('btnStartServer');
  const btnStopServer = document.getElementById('btnStopServer');

  // Conductor Action Deck Elements
  const deckArchBadge = document.getElementById('deckArchBadge');
  const btnDeckProfile = document.getElementById('btnDeckProfile');
  const btnDeckSetupRunner = document.getElementById('btnDeckSetupRunner');
  const btnDeckLaunchFull = document.getElementById('btnDeckLaunchFull');
  const btnDeckTokens = document.getElementById('btnDeckTokens');
  const btnDeckInterrogate = document.getElementById('btnDeckInterrogate');
  const btnDeckDocs = document.getElementById('btnDeckDocs');
  const badgeAgent = document.getElementById('badgeAgent');

  // Agent Chat & Terminal Elements
  const agentEngineSelect = document.getElementById('agentEngineSelect');
  const agentEnvSelect = document.getElementById('agentEnvSelect');
  const chkAgentAutoScroll = document.getElementById('chkAgentAutoScroll');
  const btnClearAgentLogs = document.getElementById('btnClearAgentLogs');
  const agentTerminalOutput = document.getElementById('agentTerminalOutput');
  const agentPromptInput = document.getElementById('agentPromptInput');
  const btnSendAgentPrompt = document.getElementById('btnSendAgentPrompt');
  const btnStopAgentPrompt = document.getElementById('btnStopAgentPrompt');

  // Badges
  const badgePorts = document.getElementById('badgePorts');
  const badgeLogs = document.getElementById('badgeLogs');
  const badgeGit = document.getElementById('badgeGit');

  // Tables
  const portsTableBody = document.getElementById('portsTableBody');
  const btnRefreshPorts = document.getElementById('btnRefreshPorts');
  const btnRefreshGit = document.getElementById('btnRefreshGit');
  const btnFilterProjectPorts = document.getElementById('btnFilterProjectPorts');
  const btnFilterAllPorts = document.getElementById('btnFilterAllPorts');
  const gitChangesCount = document.getElementById('gitChangesCount');
  const gitChangesBody = document.getElementById('gitChangesBody');

  // Logs
  const terminalOutput = document.getElementById('terminalOutput');
  const btnClearLogs = document.getElementById('btnClearLogs');
  const chkAutoScroll = document.getElementById('chkAutoScroll');

  // Git
  const gitBranchName = document.getElementById('gitBranchName');
  const gitWorkingStatus = document.getElementById('gitWorkingStatus');
  const gitUncommitted = document.getElementById('gitUncommitted');
  const gitAheadBehind = document.getElementById('gitAheadBehind');

  // 1. Initial Load from Query Params or Injected Global
  const params = new URLSearchParams(window.location.search);
  const initialPath = params.get('path') || window.__INITIAL_PROJECT_PATH__;
  if (initialPath) {
    loadProject(initialPath);
  } else {
    projectName.textContent = 'No Project Selected';
    projectPath.textContent = 'Open a project from the Workspace Tree canvas';
    refreshPorts();
  }

  // 2. Tauri event listener for project switching
  if (window.__TAURI__ && window.__TAURI__.event && window.__TAURI__.event.listen) {
    window.__TAURI__.event.listen('switch-project', (event) => {
      if (event.payload && event.payload.path) {
        loadProject(event.payload.path);
      }
    });

    window.__TAURI__.event.listen('server-log', (event) => {
      const { text, stream, path: logPath } = event.payload || {};
      if (!logPath || logPath === currentPath) {
        appendLog(text || '', stream || 'stdout');
      }
    });
  }

  // 3. Tab Switching
  const tabButtons = document.querySelectorAll('.tab-btn');
  const tabPanes = document.querySelectorAll('.tab-pane');
  tabButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      const targetId = btn.getAttribute('data-tab');
      tabButtons.forEach(b => b.classList.remove('active'));
      tabPanes.forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      const pane = document.getElementById(targetId);
      if (pane) pane.classList.add('active');
    });
  });

  // 4. Load Project Data
  async function loadProject(targetPath) {
    currentPath = targetPath;
    projectPath.textContent = targetPath;
    const baseName = targetPath.replace(/\\/g, '/').split('/').filter(Boolean).pop() || 'Project';
    projectName.textContent = baseName;
    document.title = `${baseName} — Cockpit`;

    // Detect OS & translation
    try {
      const transRes = await fetch(`/api/translate-path?path=${encodeURIComponent(targetPath)}`);
      const trans = await transRes.json();
      if (trans.isWsl) {
        projectOsBadge.textContent = 'Ubuntu (WSL)';
        projectOsBadge.className = 'os-pill ubuntu';
      } else {
        projectOsBadge.textContent = 'Windows';
        projectOsBadge.className = 'os-pill windows';
      }
    } catch {}

    // Load details & scripts
    try {
      const detRes = await fetch(`/api/project-details?path=${encodeURIComponent(targetPath)}`);
      const det = await detRes.json();
      if (det.success && det.details) {
        currentProject = det.details;
        projectTypeBadge.textContent = det.details.projectType || 'Project';
        populateScripts(det.details.scripts || [], det.details.defaultScript);
      }
    } catch {}

    // Load diagnostics
    refreshPorts();
    refreshGitStatus();
    checkServerStatus();
    checkArchitectureStatus();
    startSseLogs();
  }

  // Modal Elements
  const customCmdModal = document.getElementById('customCmdModal');
  const btnCloseCustomCmd = document.getElementById('btnCloseCustomCmd');
  const btnCancelCustomCmd = document.getElementById('btnCancelCustomCmd');
  const btnSaveCustomCmd = document.getElementById('btnSaveCustomCmd');
  const customCmdFolder = document.getElementById('customCmdFolder');
  const customCmdCustomFolder = document.getElementById('customCmdCustomFolder');
  const customCmdInput = document.getElementById('customCmdInput');
  const customCmdPreviewFolder = document.getElementById('customCmdPreviewFolder');
  const customCmdPreviewExec = document.getElementById('customCmdPreviewExec');

  function normalizeKey(p) {
    return (p || '').toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '');
  }

  function formatScriptOptionLabel(s, rootPath) {
    let folderTag = 'root';
    if (s.cwd && rootPath) {
      const normCwd = s.cwd.replace(/\\/g, '/').replace(/\/+$/, '');
      const normRoot = rootPath.replace(/\\/g, '/').replace(/\/+$/, '');
      if (normCwd.startsWith(normRoot)) {
        folderTag = normCwd.slice(normRoot.length).replace(/^\/+/, '') || 'root';
      } else {
        folderTag = normCwd.split('/').pop() || 'root';
      }
    } else if (s.name && s.name.includes(':')) {
      folderTag = s.name.split(':')[0].trim();
    }
    return `📁 ${folderTag} ➔ ${s.command}`;
  }

  function updateScriptCwdDisplay() {
    if (!scriptCwdBadge || !scriptCwdText) return;
    const selected = scriptSelect.options[scriptSelect.selectedIndex];
    if (!selected || !selected.value || selected.value === '__custom__') {
      scriptCwdBadge.classList.add('hidden');
      return;
    }
    const cwd = selected.getAttribute('data-cwd');
    if (cwd) {
      const normCwd = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
      const normProj = (currentPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
      let rel = normCwd.startsWith(normProj) ? normCwd.slice(normProj.length).replace(/^\/+/, '') : normCwd.split('/').pop();
      scriptCwdText.textContent = rel || 'root';
      scriptCwdBadge.classList.remove('hidden');
    } else {
      scriptCwdText.textContent = 'root';
      scriptCwdBadge.classList.remove('hidden');
    }
  }

  function openCustomCommandModal() {
    if (!customCmdModal) return;

    customCmdFolder.innerHTML = '';
    const rootOpt = document.createElement('option');
    rootOpt.value = '';
    rootOpt.textContent = '📁 / (Project Root)';
    customCmdFolder.appendChild(rootOpt);

    const subfolderSet = new Set();
    if (currentProject && currentProject.subfolders) {
      currentProject.subfolders.forEach(s => subfolderSet.add(s));
    }
    if (currentProject && currentProject.scripts) {
      currentProject.scripts.forEach(s => {
        if (s.cwd) {
          const normCwd = s.cwd.replace(/\\/g, '/').replace(/\/+$/, '');
          const normProj = (currentPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
          if (normCwd.startsWith(normProj)) {
            const rel = normCwd.slice(normProj.length).replace(/^\/+/, '');
            if (rel) subfolderSet.add(rel);
          }
        }
      });
    }

    subfolderSet.forEach(sub => {
      const opt = document.createElement('option');
      opt.value = sub;
      opt.textContent = `📁 ${sub}`;
      customCmdFolder.appendChild(opt);
    });

    const otherOpt = document.createElement('option');
    otherOpt.value = '__other__';
    otherOpt.textContent = '✏️ Custom relative path...';
    customCmdFolder.appendChild(otherOpt);

    customCmdCustomFolder.classList.add('hidden');
    customCmdCustomFolder.value = '';
    customCmdInput.value = '';

    updateCustomCmdPreview();
    customCmdModal.classList.remove('hidden');
    setTimeout(() => { customCmdInput.focus(); }, 60);
  }

  function closeCustomCommandModal() {
    if (customCmdModal) {
      customCmdModal.classList.add('hidden');
    }
    if (scriptSelect.value === '__custom__') {
      scriptSelect.selectedIndex = 0;
      updateScriptCwdDisplay();
    }
  }

  function getSelectedWorkingDir() {
    if (customCmdFolder.value === '__other__') {
      return (customCmdCustomFolder.value || '').trim();
    }
    return customCmdFolder.value || '';
  }

  function updateCustomCmdPreview() {
    const relFolder = getSelectedWorkingDir();
    const cmd = (customCmdInput.value || '').trim();
    if (customCmdPreviewFolder) {
      customCmdPreviewFolder.textContent = relFolder ? `/${relFolder}` : '/ (root)';
    }
    if (customCmdPreviewExec) {
      customCmdPreviewExec.textContent = cmd || '—';
    }
  }

  if (customCmdFolder) {
    customCmdFolder.addEventListener('change', () => {
      if (customCmdFolder.value === '__other__') {
        customCmdCustomFolder.classList.remove('hidden');
        customCmdCustomFolder.focus();
      } else {
        customCmdCustomFolder.classList.add('hidden');
      }
      updateCustomCmdPreview();
    });
  }

  if (customCmdCustomFolder) {
    customCmdCustomFolder.addEventListener('input', updateCustomCmdPreview);
  }

  if (customCmdInput) {
    customCmdInput.addEventListener('input', updateCustomCmdPreview);
  }

  if (btnCloseCustomCmd) btnCloseCustomCmd.addEventListener('click', closeCustomCommandModal);
  if (btnCancelCustomCmd) btnCancelCustomCmd.addEventListener('click', closeCustomCommandModal);

  if (btnSaveCustomCmd) {
    btnSaveCustomCmd.addEventListener('click', () => {
      const cmd = (customCmdInput.value || '').trim();
      if (!cmd) {
        alert('Please enter a command to execute.');
        customCmdInput.focus();
        return;
      }
      const relFolder = getSelectedWorkingDir();
      const fullCwd = relFolder ? (currentPath.replace(/[\\\/]+$/, '') + '/' + relFolder.replace(/\\/g, '/')) : '';
      const folderLabel = relFolder || 'root';

      const projKey = normalizeKey(currentPath);
      const opt = document.createElement('option');
      opt.value = cmd;
      opt.setAttribute('data-cwd', fullCwd);
      opt.textContent = `📁 ${folderLabel} ➔ ${cmd} (Custom)`;
      opt.selected = true;

      scriptSelect.insertBefore(opt, scriptSelect.firstChild);
      scriptSelect.value = cmd;

      localStorage.setItem('workspace_cmd_' + projKey, cmd);
      if (fullCwd) {
        localStorage.setItem('workspace_cwd_' + projKey, fullCwd);
      }

      if (customCmdModal) customCmdModal.classList.add('hidden');
      updateScriptCwdDisplay();
    });
  }

  function populateScripts(scripts, defaultScript) {
    scriptSelect.innerHTML = '';
    const projKey = normalizeKey(currentPath);
    const savedCmd = localStorage.getItem('workspace_cmd_' + projKey);
    const savedCwd = localStorage.getItem('workspace_cwd_' + projKey);

    const isLaravel = defaultScript && defaultScript.includes('artisan');
    const isStaleNpm = isLaravel && savedCmd && !savedCmd.includes('artisan');

    if (!scripts || scripts.length === 0) {
      if (savedCmd) {
        const opt = document.createElement('option');
        opt.value = savedCmd;
        opt.setAttribute('data-cwd', savedCwd || '');
        const fName = savedCwd ? savedCwd.replace(/\\/g, '/').split('/').pop() : 'root';
        opt.textContent = `📁 ${fName} ➔ ${savedCmd} (Custom)`;
        opt.selected = true;
        scriptSelect.appendChild(opt);
      } else {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'No preset scripts found';
        scriptSelect.appendChild(opt);
      }
      const customOpt = document.createElement('option');
      customOpt.value = '__custom__';
      customOpt.textContent = '⚙️ Custom command...';
      scriptSelect.appendChild(customOpt);
      setupScriptSelectHandler(projKey);
      return;
    }

    let hasSelected = false;
    scripts.forEach(s => {
      const opt = document.createElement('option');
      opt.value = s.command;
      opt.setAttribute('data-cwd', s.cwd || '');
      opt.setAttribute('data-name', s.name || '');
      opt.textContent = formatScriptOptionLabel(s, currentPath);

      if (!isStaleNpm && savedCmd && s.command === savedCmd) {
        opt.selected = true;
        hasSelected = true;
      } else if ((!savedCmd || isStaleNpm) && !hasSelected && (s.name === defaultScript || s.command === defaultScript)) {
        opt.selected = true;
        hasSelected = true;
      }
      scriptSelect.appendChild(opt);
    });

    if (savedCmd && !hasSelected && !isStaleNpm) {
      const customOpt = document.createElement('option');
      customOpt.value = savedCmd;
      customOpt.setAttribute('data-cwd', savedCwd || '');
      const fName = savedCwd ? savedCwd.replace(/\\/g, '/').split('/').pop() : 'root';
      customOpt.textContent = `📁 ${fName} ➔ ${savedCmd} (Custom)`;
      customOpt.selected = true;
      scriptSelect.insertBefore(customOpt, scriptSelect.firstChild);
    }

    const customPromptOpt = document.createElement('option');
    customPromptOpt.value = '__custom__';
    customPromptOpt.textContent = '⚙️ Custom command...';
    scriptSelect.appendChild(customPromptOpt);

    setupScriptSelectHandler(projKey);
  }

  function setupScriptSelectHandler(projKey) {
    scriptSelect.onchange = () => {
      if (scriptSelect.value === '__custom__') {
        openCustomCommandModal();
        return;
      }
      if (scriptSelect.value) {
        localStorage.setItem('workspace_cmd_' + projKey, scriptSelect.value);
        const sel = scriptSelect.options[scriptSelect.selectedIndex];
        const cwd = sel ? sel.getAttribute('data-cwd') : '';
        if (cwd) {
          localStorage.setItem('workspace_cwd_' + projKey, cwd);
        }
      }
      updateScriptCwdDisplay();
    };
    updateScriptCwdDisplay();
  }

  // 5. Ports Inspector
  let portFilterMode = 'project';

  async function refreshPorts() {
    try {
      const q = currentPath ? `?path=${encodeURIComponent(currentPath)}` : '';
      const res = await fetch(`/api/active-ports${q}`);
      const data = await res.json();
      activePortList = data.ports || [];

      renderPorts(activePortList);
    } catch (err) {
      portsTableBody.innerHTML = `<tr><td colspan="6" class="table-empty">Failed to scan ports</td></tr>`;
    }
  }

  function renderPorts(ports) {
    // Determine project ports vs total dev ports
    const projectPorts = ports.filter(p => p.isProjectPort);
    const displayPorts = (portFilterMode === 'project') ? projectPorts : ports;

    // Tab badge reflects active project ports count
    if (projectPorts.length > 0) {
      badgePorts.textContent = projectPorts.length;
      badgePorts.classList.remove('hidden');
    } else {
      badgePorts.classList.add('hidden');
    }

    if (!displayPorts || displayPorts.length === 0) {
      const emptyMsg = (portFilterMode === 'project')
        ? `No active listening ports for this project.<br><span style="font-size:12px;color:var(--text-muted);font-weight:normal;">Switch to "🌐 All Dev Ports" or start the server.</span>`
        : `No active dev listening ports found`;
      portsTableBody.innerHTML = `<tr><td colspan="6" class="table-empty">${emptyMsg}</td></tr>`;
      return;
    }

    portsTableBody.innerHTML = displayPorts.map(p => {
      const pidStr = p.pid ? String(p.pid) : '—';
      const nameStr = p.name || `Port ${p.port}`;
      const isProj = Boolean(p.isProjectPort);
      const isWsl = p.os === 'wsl';
      const badgeHtml = isProj
        ? `<span class="type-pill" style="background:#e0f2fe;color:#0369a1;margin-left:6px;font-size:10px;">Project</span>`
        : '';
      const osBadge = isWsl
        ? `<span class="type-pill" style="background:#fef3c7;color:#b45309;margin-left:5px;font-size:10px;">Ubuntu WSL</span>`
        : `<span class="type-pill" style="background:#f1f5f9;color:#475569;margin-left:5px;font-size:10px;">Windows</span>`;
      return `
        <tr>
          <td><strong>:${p.port}</strong>${badgeHtml}${osBadge}</td>
          <td><span class="type-pill">${p.protocol || 'TCP'}</span></td>
          <td><code>${pidStr}</code></td>
          <td>${nameStr}</td>
          <td><span class="env-status-pill matched">Listening</span></td>
          <td>
            <button class="pill-btn danger" onclick="window.killPortItem(${p.port}, ${p.pid || 'null'}, '${p.os || 'windows'}')">
              Kill Process
            </button>
          </td>
        </tr>
      `;
    }).join('');
  }

  if (btnFilterProjectPorts && btnFilterAllPorts) {
    btnFilterProjectPorts.addEventListener('click', () => {
      portFilterMode = 'project';
      btnFilterProjectPorts.classList.add('active');
      btnFilterAllPorts.classList.remove('active');
      renderPorts(activePortList);
    });

    btnFilterAllPorts.addEventListener('click', () => {
      portFilterMode = 'all';
      btnFilterAllPorts.classList.add('active');
      btnFilterProjectPorts.classList.remove('active');
      renderPorts(activePortList);
    });
  }

  window.killPortItem = async function (port, pid, osHint = 'windows') {
    if (port === 7337) {
      alert("Port 7337 is Workspace Tree's internal daemon port and is protected.\nTo quit Workspace Tree, use Settings or exit the application.");
      return;
    }

    try {
      const res = await fetch('/api/kill-port', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ port, pid, os: osHint })
      });
      const data = await res.json();
      if (data.success) {
        appendLog(`[System] Terminated process on port :${port}`, 'system');
        setTimeout(refreshPorts, 600);
      } else {
        alert(data.error || `Failed to kill process on port :${port}`);
      }
    } catch (err) {
      alert('Failed to kill port process: ' + err.message);
    }
  };

  btnRefreshPorts.addEventListener('click', refreshPorts);

  // Helper
  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // 7. Git Status
  async function refreshGitStatus() {
    if (!currentPath) return;
    try {
      const res = await fetch(`/api/git-status?path=${encodeURIComponent(currentPath)}`);
      const data = await res.json();
      if (data.success && data.isGit) {
        gitBranchName.textContent = data.branch || 'main';
        const count = data.uncommittedCount ?? data.dirtyCount ?? (data.files ? data.files.length : 0);
        gitWorkingStatus.textContent = data.status || (count > 0 ? 'Modified' : 'Clean');
        gitUncommitted.textContent = count > 0 ? `${count} uncommitted file(s)` : 'Clean';
        gitAheadBehind.textContent = data.aheadBehind || 'Up to date';

        if (count > 0) {
          badgeGit.textContent = count;
          badgeGit.classList.remove('hidden');
        } else {
          badgeGit.classList.add('hidden');
        }

        renderGitChanges(data.files || data.dirtyFiles || []);
      } else {
        gitBranchName.textContent = 'Not a git repo';
        gitWorkingStatus.textContent = '—';
        gitUncommitted.textContent = '—';
        gitAheadBehind.textContent = '—';
        badgeGit.classList.add('hidden');
        renderGitChanges([]);
      }
    } catch {
      renderGitChanges([]);
    }
  }

  function renderGitChanges(files) {
    if (!gitChangesBody) return;
    if (gitChangesCount) {
      gitChangesCount.textContent = files.length;
    }
    if (!files || files.length === 0) {
      gitChangesBody.innerHTML = `<tr><td colspan="2" class="table-empty">No uncommitted changes detected. Working tree clean.</td></tr>`;
      return;
    }

    gitChangesBody.innerHTML = files.map(f => {
      const st = (f.status || 'M').trim();
      let badgeClass = 'modified';
      let label = 'M';
      if (st.includes('?') || st === '??') {
        badgeClass = 'untracked';
        label = '??';
      } else if (st.includes('D')) {
        badgeClass = 'deleted';
        label = 'D';
      } else if (st.includes('A')) {
        badgeClass = 'added';
        label = 'A';
      } else {
        badgeClass = 'modified';
        label = st || 'M';
      }

      const filePath = f.path || f.file || '';
      return `
        <tr>
          <td><span class="git-status-badge ${badgeClass}" title="${label}">${label}</span></td>
          <td><code>${escapeHtml(filePath)}</code></td>
        </tr>
      `;
    }).join('');
  }

  btnRefreshGit.addEventListener('click', refreshGitStatus);

  // 8. Server Controls & Live Logging
  btnStartServer.addEventListener('click', async () => {
    const selectedOpt = scriptSelect.options[scriptSelect.selectedIndex];
    const cmd = scriptSelect.value;
    const cwd = selectedOpt ? selectedOpt.getAttribute('data-cwd') : null;
    if (!cmd) {
      alert('Please select or specify a command to run.');
      return;
    }
    localStorage.setItem('workspace_cmd_' + normalizeKey(currentPath), cmd);

    const folderDesc = cwd ? cwd.replace(/\\/g, '/').split('/').filter(Boolean).pop() : 'root';
    appendLog(`[System] Starting: ${cmd} (Folder: ${folderDesc})...`, 'system');
    btnStartServer.disabled = true;

    try {
      const res = await fetch('/api/server-start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: currentPath,
          command: cmd,
          cwd: cwd || undefined,
          customName: projectName.textContent
        })
      });
      const data = await res.json();
      if (data.success) {
        setServerRunning(true);
        startSseLogs();
      } else {
        appendLog(`[System Error] ${data.error || 'Failed to start'}`, 'stderr');
      }
    } catch (err) {
      appendLog(`[System Error] ${err.message}`, 'stderr');
    } finally {
      btnStartServer.disabled = false;
    }
  });

  btnStopServer.addEventListener('click', async () => {
    btnStopServer.disabled = true;
    try {
      await fetch('/api/server-stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: currentPath })
      });
      appendLog('[System] Server stopped.', 'system');
      setServerRunning(false);
      setTimeout(refreshPorts, 1000);
    } catch (err) {
      appendLog(`[System Error] ${err.message}`, 'stderr');
    } finally {
      btnStopServer.disabled = false;
    }
  });

  async function checkServerStatus() {
    try {
      const res = await fetch('/api/server-status');
      const data = await res.json();
      const running = data.servers && data.servers.some(s => s.projectPath === currentPath || s.path === currentPath);
      setServerRunning(running);
      if (running) {
        startSseLogs();
      }
    } catch {}
  }

  function setServerRunning(running) {
    isServerRunning = running;
    if (running) {
      btnStartServer.classList.add('hidden');
      btnStopServer.classList.remove('hidden');
      badgeLogs.classList.remove('hidden');
    } else {
      btnStartServer.classList.remove('hidden');
      btnStopServer.classList.add('hidden');
      badgeLogs.classList.add('hidden');
    }
  }

  function startSseLogs() {
    if (sseSource) return;
    try {
      sseSource = new EventSource('/api/server-stream');
      sseSource.onmessage = (event) => {
        try {
          const payload = JSON.parse(event.data);
          if (payload.type === 'agent-stream') {
            appendAgentLog(payload.text, payload.stream || 'stdout');
          } else if (payload.text) {
            appendLog(payload.text, payload.stream || 'stdout');
          }
        } catch {
          appendLog(event.data, 'stdout');
        }
      };
      sseSource.onerror = () => {
        // SSE will auto-retry
      };
    } catch {}
  }

  function appendLog(text, stream) {
    const line = document.createElement('div');
    line.className = `terminal-line ${stream}`;
    line.textContent = text;
    terminalOutput.appendChild(line);

    if (chkAutoScroll.checked) {
      terminalOutput.scrollTop = terminalOutput.scrollHeight;
    }
  }

  btnClearLogs.addEventListener('click', () => {
    terminalOutput.innerHTML = '';
  });

  // 9. Launch Action Buttons
  async function launchAction(action) {
    if (!currentPath) return;
    try {
      await fetch('/api/launch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, path: currentPath })
      });
    } catch {}
  }

  btnVscode.addEventListener('click', () => launchAction('vscode'));
  btnTerminal.addEventListener('click', () => launchAction('terminal'));
  btnExplorer.addEventListener('click', () => launchAction('explorer'));

  btnCopyPath.addEventListener('click', () => {
    if (!currentPath) return;
    navigator.clipboard.writeText(currentPath);
    btnCopyPath.textContent = 'Copied!';
    setTimeout(() => { btnCopyPath.textContent = 'Copy'; }, 1800);
  });

  // ================================================================
  // 10. Conductor Action Deck & Agent Chat Implementation
  // ================================================================

  function switchToTab(targetId) {
    tabButtons.forEach(b => {
      b.classList.toggle('active', b.getAttribute('data-tab') === targetId);
    });
    tabPanes.forEach(p => {
      p.classList.toggle('active', p.id === targetId);
    });
  }

  async function checkArchitectureStatus() {
    if (!currentPath) return;
    try {
      const res = await fetch('/api/conductor/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: currentPath })
      });
      const data = await res.json();
      if (data.success && data.content) {
        if (deckArchBadge) {
          deckArchBadge.textContent = 'Profiled 🟢';
          deckArchBadge.className = 'deck-badge profiled';
        }
        if (btnDeckProfile) {
          btnDeckProfile.innerHTML = '<span>🔄</span> Re-scan Stack';
          btnDeckProfile.classList.remove('highlight');
        }
      } else {
        if (deckArchBadge) {
          deckArchBadge.textContent = 'Unprofiled';
          deckArchBadge.className = 'deck-badge unprofiled';
        }
        if (btnDeckProfile) {
          btnDeckProfile.innerHTML = '<span>🔍</span> Scan & Profile Stack';
          btnDeckProfile.classList.add('highlight');
        }
      }
    } catch {}
  }

  if (btnDeckProfile) {
    btnDeckProfile.addEventListener('click', async () => {
      btnDeckProfile.disabled = true;
      appendLog('[Conductor] Scanning project stack & running detect_stack.py...', 'system');
      switchToTab('tabLogs');
      try {
        const res = await fetch('/api/conductor/profile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: currentPath, forceRescan: true })
        });
        const data = await res.json();
        if (data.success) {
          appendLog(`[Conductor] ✅ Successfully generated canonical ARCHITECTURE.md!`, 'stdout');
          checkArchitectureStatus();
        } else {
          appendLog(`[Conductor Error] ${data.error || 'Failed to profile stack'}`, 'stderr');
        }
      } catch (err) {
        appendLog(`[Conductor Error] ${err.message}`, 'stderr');
      } finally {
        btnDeckProfile.disabled = false;
      }
    });
  }

  if (btnDeckSetupRunner) {
    btnDeckSetupRunner.addEventListener('click', async () => {
      btnDeckSetupRunner.disabled = true;
      appendLog('[Conductor] Generating scripts/dev.ps1 and scripts/dev.sh...', 'system');
      switchToTab('tabLogs');
      try {
        const res = await fetch('/api/conductor/generate-runner', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: currentPath })
        });
        const data = await res.json();
        if (data.success) {
          appendLog(`[Conductor] ✅ Generated cross-platform runners: ${data.files.join(', ')}`, 'stdout');
          const isWsl = projectOsBadge.textContent.includes('Ubuntu');
          const scriptCmd = isWsl ? 'bash scripts/dev.sh' : 'powershell -ExecutionPolicy Bypass -File scripts/dev.ps1';
          const opt = document.createElement('option');
          opt.value = scriptCmd;
          opt.textContent = `🚀 Full Stack Runner (${isWsl ? 'dev.sh' : 'dev.ps1'})`;
          scriptSelect.insertBefore(opt, scriptSelect.firstChild);
          scriptSelect.selectedIndex = 0;
          updateScriptCwdDisplay();
        } else {
          appendLog(`[Conductor Error] ${data.error || 'Failed to generate runner'}`, 'stderr');
        }
      } catch (err) {
        appendLog(`[Conductor Error] ${err.message}`, 'stderr');
      } finally {
        btnDeckSetupRunner.disabled = false;
      }
    });
  }

  if (btnDeckLaunchFull) {
    btnDeckLaunchFull.addEventListener('click', async () => {
      const isWsl = projectOsBadge.textContent.includes('Ubuntu');
      const scriptCmd = isWsl ? 'bash scripts/dev.sh' : 'powershell -ExecutionPolicy Bypass -File scripts/dev.ps1';
      appendLog(`[Conductor] 🚀 Launching full dev stack (${scriptCmd})...`, 'system');
      switchToTab('tabLogs');
      btnDeckLaunchFull.disabled = true;
      try {
        const res = await fetch('/api/server-start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            path: currentPath,
            command: scriptCmd,
            name: `${projectName.textContent} (Full Stack)`
          })
        });
        const data = await res.json();
        if (data.success) {
          setServerRunning(true);
          startSseLogs();
        } else {
          appendLog(`[Conductor Error] ${data.error || 'Failed to start full stack'}`, 'stderr');
        }
      } catch (err) {
        appendLog(`[Conductor Error] ${err.message}`, 'stderr');
      } finally {
        btnDeckLaunchFull.disabled = false;
      }
    });
  }

  if (btnDeckTokens) {
    btnDeckTokens.addEventListener('click', async () => {
      btnDeckTokens.disabled = true;
      appendLog('[Conductor] Generating 60-30-10 Design Tokens & DESIGN.md...', 'system');
      switchToTab('tabLogs');
      try {
        const res = await fetch('/api/conductor/generate-tokens', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: currentPath })
        });
        const data = await res.json();
        if (data.success) {
          appendLog(`[Conductor] ✅ Generated DESIGN.md with 60-30-10 color hierarchy & typography tokens!`, 'stdout');
        } else {
          appendLog(`[Conductor Error] ${data.error || 'Failed to generate tokens'}`, 'stderr');
        }
      } catch (err) {
        appendLog(`[Conductor Error] ${err.message}`, 'stderr');
      } finally {
        btnDeckTokens.disabled = false;
      }
    });
  }

  if (btnDeckInterrogate) {
    btnDeckInterrogate.addEventListener('click', () => {
      switchToTab('tabAgent');
      if (agentPromptInput) {
        agentPromptInput.value = '/interrogate Review uncommitted diffs for contract violations, edge cases, and missing tests';
        executeAgentPrompt();
      }
    });
  }

  if (btnDeckDocs) {
    btnDeckDocs.addEventListener('click', () => {
      switchToTab('tabAgent');
      if (agentPromptInput) {
        agentPromptInput.value = '/doc-craft Audit codebase and generate publication-grade system documentation';
        executeAgentPrompt();
      }
    });
  }

  function appendAgentLog(text, stream) {
    if (!agentTerminalOutput) return;
    const line = document.createElement('div');
    line.className = `terminal-line ${stream}`;
    line.textContent = text;
    agentTerminalOutput.appendChild(line);

    if (chkAgentAutoScroll && chkAgentAutoScroll.checked) {
      agentTerminalOutput.scrollTop = agentTerminalOutput.scrollHeight;
    }
    if (badgeAgent) badgeAgent.classList.remove('hidden');
  }

  async function executeAgentPrompt(customPrompt = null) {
    const text = customPrompt || (agentPromptInput ? agentPromptInput.value.trim() : '');
    if (!text || !currentPath) return;

    const engine = agentEngineSelect ? agentEngineSelect.value : 'agy';
    const env = agentEnvSelect ? agentEnvSelect.value : (projectOsBadge.textContent.includes('Ubuntu') ? 'ubuntu' : 'windows');

    appendAgentLog(`\n> [USER] ${text}\n`, 'system');
    if (btnSendAgentPrompt) btnSendAgentPrompt.disabled = true;

    try {
      startSseLogs();
      const res = await fetch('/api/conductor/agent-exec', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: currentPath,
          prompt: text,
          engine,
          env
        })
      });
      const data = await res.json();
      if (!data.success) {
        appendAgentLog(`❌ ${data.error || 'Failed to dispatch agent'}`, 'stderr');
      }
    } catch (err) {
      appendAgentLog(`❌ Network error: ${err.message}`, 'stderr');
    } finally {
      if (btnSendAgentPrompt) btnSendAgentPrompt.disabled = false;
      if (agentPromptInput && !customPrompt) agentPromptInput.value = '';
    }
  }

  if (btnSendAgentPrompt) {
    btnSendAgentPrompt.addEventListener('click', () => executeAgentPrompt());
  }

  if (agentPromptInput) {
    agentPromptInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        executeAgentPrompt();
      }
    });
  }

  if (btnClearAgentLogs) {
    btnClearAgentLogs.addEventListener('click', () => {
      if (agentTerminalOutput) agentTerminalOutput.innerHTML = '';
      if (badgeAgent) badgeAgent.classList.add('hidden');
    });
  }

  document.querySelectorAll('.prompt-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      const prompt = chip.getAttribute('data-prompt');
      if (agentPromptInput) {
        agentPromptInput.value = prompt;
        agentPromptInput.focus();
      }
    });
  });
})();
