import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { exec, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');

const PORT = parseInt(process.env.PORT || '7337', 10);

// Ignore lists to keep navigation smooth and prevent deep freezes
const IGNORED_NAMES = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  'AppData',
  'Local Settings',
  'Application Data',
  '$RECYCLE.BIN',
  'System Volume Information',
  '.cache',
  '.npm',
  '.pnpm',
  '.yarn',
  'dist',
  'build',
  'target',
  'vendor',
  'venv',
  '.venv',
  '__pycache__',
  '.next',
  '.nuxt',
  'NTUSER.DAT',
  'ntuser.dat.LOG1',
  'ntuser.dat.LOG2',
  'ntuser.ini'
]);

// Known project indicator files
const PROJECT_INDICATORS = [
  { file: 'artisan', type: 'PHP (Laravel)', icon: 'php' },
  { file: 'composer.json', type: 'PHP', icon: 'php' },
  { file: 'package.json', type: 'Node.js', icon: 'node' },
  { file: 'server.js', type: 'Node.js (Express)', icon: 'node' },
  { file: 'Cargo.toml', type: 'Rust', icon: 'rust' },
  { file: 'pyproject.toml', type: 'Python', icon: 'python' },
  { file: 'requirements.txt', type: 'Python', icon: 'python' },
  { file: 'manage.py', type: 'Python (Django)', icon: 'python' },
  { file: 'Pipfile', type: 'Python', icon: 'python' },
  { file: 'setup.py', type: 'Python', icon: 'python' },
  { file: 'environment.yml', type: 'Python', icon: 'python' },
  { file: 'go.mod', type: 'Go', icon: 'go' },
  { file: 'pom.xml', type: 'Java', icon: 'java' },
  { file: '.git', type: 'Git Repo', icon: 'git' },
  { file: 'CMakeLists.txt', type: 'C/C++', icon: 'cpp' },
  { file: 'docker-compose.yml', type: 'Docker', icon: 'docker' }
];

function isWslPath(p) {
  if (!p) return false;
  const norm = p.replace(/\\/g, '/').toLowerCase();
  return norm.includes('wsl.localhost') || norm.includes('wsl$') || norm.startsWith('/home') || norm.includes('/ubuntu');
}

function toLinuxPath(wslPath) {
  const parts = wslPath.split(/[\\\/]+/).filter(Boolean);
  if (parts.length >= 2 && (parts[0].toLowerCase() === 'wsl.localhost' || parts[0].toLowerCase() === 'wsl$')) {
    return '/' + parts.slice(2).join('/');
  }
  return wslPath.replace(/\\/g, '/');
}

// Discover available roots
async function getRoots() {
  const winHome = os.homedir();
  const roots = [];

  // 1. Windows Root
  roots.push({
    id: 'win-root',
    name: 'Windows',
    subname: winHome,
    path: winHome,
    os: 'windows',
    type: 'os-root',
    icon: 'windows'
  });

  // 2. Discover Ubuntu / WSL Root
  let ubuntuPath = null;
  const potentialWslHosts = ['\\\\wsl.localhost', '\\\\wsl$'];

  for (const host of potentialWslHosts) {
    try {
      const distros = await fsp.readdir(host);
      for (const distro of distros) {
        if (distro.toLowerCase().includes('ubuntu') || distro.toLowerCase().includes('debian') || distro.toLowerCase().includes('wsl')) {
          const homeDir = path.join(host, distro, 'home');
          try {
            const users = await fsp.readdir(homeDir);
            for (const user of users) {
              const userHome = path.join(homeDir, user);
              const st = await fsp.stat(userHome);
              if (st.isDirectory()) {
                ubuntuPath = userHome;
                roots.push({
                  id: `wsl-${distro}-${user}`,
                  name: `Ubuntu (${user})`,
                  subname: `/home/${user}`,
                  path: userHome,
                  os: 'ubuntu',
                  type: 'os-root',
                  icon: 'ubuntu'
                });
                break;
              }
            }
          } catch {}
        }
      }
      if (roots.length > 1) break;
    } catch {}
  }

  // Fallback if WSL discovery didn't find specific path
  if (roots.length === 1) {
    const fallbackPath = '\\\\wsl.localhost\\Ubuntu\\home\\pheinz';
    try {
      await fsp.access(fallbackPath);
      roots.push({
        id: 'ubuntu-root',
        name: 'Ubuntu (WSL)',
        subname: '/home/pheinz',
        path: fallbackPath,
        os: 'ubuntu',
        type: 'os-root',
        icon: 'ubuntu'
      });
    } catch {
      roots.push({
        id: 'ubuntu-root',
        name: 'Ubuntu (WSL)',
        subname: 'Not currently active',
        path: '\\\\wsl.localhost\\Ubuntu',
        os: 'ubuntu',
        type: 'os-root',
        icon: 'ubuntu',
        disabled: true
      });
    }
  }

  return roots;
}

// Inspect a directory to determine if it is a project
async function inspectDirectory(dirPath) {
  let isProject = false;
  let projectType = null;
  let projectIcon = null;

  try {
    const entries = await fsp.readdir(dirPath);
    for (const item of PROJECT_INDICATORS) {
      if (entries.includes(item.file)) {
        isProject = true;
        projectType = item.type;
        projectIcon = item.icon;
        break;
      }
    }
  } catch {}

  return { isProject, projectType, projectIcon };
}

// Get comprehensive project details & detectable runnable scripts
async function getProjectDetails(dirPath) {
  const details = {
    path: dirPath,
    name: path.basename(dirPath),
    isProject: false,
    projectType: 'Folder',
    scripts: [],
    defaultScript: null,
    subfolders: []
  };

  try {
    const entries = await fsp.readdir(dirPath);
    
    // 1. Node.js / Express
    const hasPkg = entries.includes('package.json');
    const hasServerJs = entries.includes('server.js');
    const hasAppJs = entries.includes('app.js');
    const hasIndexJs = entries.includes('index.js');

    if (hasPkg || hasServerJs || hasAppJs || hasIndexJs) {
      details.isProject = true;
      details.projectType = 'Node.js';
      let isBackend = hasServerJs || hasAppJs;
      let isFrontend = false;

      if (hasPkg) {
        try {
          const pkgData = JSON.parse(await fsp.readFile(path.join(dirPath, 'package.json'), 'utf-8'));
          if (pkgData.name) details.name = pkgData.name;

          const backendIndicators = [
            'express', 'fastify', '@nestjs/core', 'koa', 'hapi', 'apollo-server',
            'socket.io', 'mongoose', 'prisma', 'typeorm', 'sequelize', 'pg', 'mysql2',
            'redis', 'dotenv', 'cors', 'helmet', 'jsonwebtoken'
          ];
          const frontendIndicators = [
            'react', 'react-dom', 'vue', 'vite', 'next', 'nuxt', '@angular/core',
            'svelte', 'astro', 'remix', 'solid-js', 'gatsby'
          ];

          const checkDeps = (key) => {
            const deps = pkgData[key] || {};
            const b = backendIndicators.some(x => !!deps[x]);
            const f = frontendIndicators.some(x => !!deps[x]);
            return [b, f];
          };

          const [b1, f1] = checkDeps('dependencies');
          const [b2, f2] = checkDeps('devDependencies');
          if (b1 || b2) isBackend = true;
          if (f1 || f2) isFrontend = true;

          if (isBackend && !isFrontend) details.projectType = 'Node.js (Backend)';
          else if (isFrontend && !isBackend) details.projectType = 'Node.js (Frontend)';
          else if (isBackend && isFrontend) details.projectType = 'Fullstack (Node.js)';

          if (pkgData.scripts) {
            const priority = isBackend && !isFrontend
              ? ['server', 'api', 'backend', 'start:backend', 'dev:backend', 'start:server', 'dev:server', 'start', 'dev', 'serve', 'build']
              : ['dev', 'start', 'serve', 'server', 'api', 'build', 'preview', 'test'];

            for (const s of priority) {
              if (pkgData.scripts[s]) {
                details.scripts.push({ name: s, command: `npm run ${s}` });
              }
            }
            // Add any remaining scripts
            for (const [s, cmd] of Object.entries(pkgData.scripts)) {
              if (!priority.includes(s)) {
                details.scripts.push({ name: s, command: `npm run ${s}` });
              }
            }
          }
        } catch {}
      }

      // Standalone Node/Express server fallbacks
      const hasRunScript = details.scripts.some(s => s.name === 'server' || s.name === 'dev' || s.name === 'start');
      if (!hasRunScript || (isBackend && !details.scripts.some(s => s.name.includes('server')))) {
        if (hasServerJs) details.scripts.unshift({ name: 'node server.js', command: 'node server.js' });
        if (hasAppJs && !details.scripts.some(s => s.name === 'node app.js')) details.scripts.push({ name: 'node app.js', command: 'node app.js' });
        if (hasIndexJs && !details.scripts.some(s => s.name === 'node index.js')) details.scripts.push({ name: 'node index.js', command: 'node index.js' });
      }
    }

    // 2. Rust (Cargo.toml)
    if (entries.includes('Cargo.toml')) {
      details.isProject = true;
      details.projectType = 'Rust';
      details.scripts.push({ name: 'run', command: 'cargo run' });
      details.scripts.push({ name: 'test', command: 'cargo test' });
      details.scripts.push({ name: 'build', command: 'cargo build' });
    }

    // 3. Python (FastAPI, Flask, Django, Streamlit, Scripts, Virtualenvs)
    const isPython = entries.includes('pyproject.toml') ||
      entries.includes('requirements.txt') ||
      entries.includes('manage.py') ||
      entries.includes('Pipfile') ||
      entries.includes('setup.py') ||
      entries.includes('environment.yml') ||
      entries.includes('main.py') ||
      entries.includes('app.py') ||
      entries.includes('server.py') ||
      entries.includes('api.py') ||
      entries.includes('run.py');

    if (isPython) {
      details.isProject = true;
      if (details.projectType === 'Folder' || details.projectType === 'Node.js') {
        details.projectType = entries.includes('manage.py') ? 'Python (Django)' : 'Python';
      }

      const isWsl = isWslPath(dirPath);
      let pyBin = isWsl ? 'python3 -u' : 'python -u';
      if (isWsl) {
        if (fs.existsSync(path.join(dirPath, '.venv', 'bin', 'python'))) pyBin = '.venv/bin/python -u';
        else if (fs.existsSync(path.join(dirPath, 'venv', 'bin', 'python'))) pyBin = 'venv/bin/python -u';
      } else {
        if (fs.existsSync(path.join(dirPath, '.venv', 'Scripts', 'python.exe'))) pyBin = '.\\.venv\\Scripts\\python.exe -u';
        else if (fs.existsSync(path.join(dirPath, 'venv', 'Scripts', 'python.exe'))) pyBin = '.\\venv\\Scripts\\python.exe -u';
      }

      // Django
      if (entries.includes('manage.py')) {
        details.scripts.push({ name: 'django runserver', command: `${pyBin} manage.py runserver` });
        details.scripts.push({ name: 'django migrate', command: `${pyBin} manage.py migrate` });
      }

      // FastAPI / Uvicorn check
      let isFastApi = false;
      for (const f of ['main.py', 'app.py', 'api.py', 'server.py']) {
        if (entries.includes(f)) {
          try {
            const content = await fsp.readFile(path.join(dirPath, f), 'utf-8');
            if (content.includes('FastAPI') || content.includes('fastapi')) {
              isFastApi = true;
              const mod = f.replace(/\.py$/, '');
              details.scripts.push({ name: 'fastapi dev (uvicorn)', command: `uvicorn ${mod}:app --reload` });
              break;
            }
          } catch {}
        }
      }

      // Streamlit
      if (entries.includes('streamlit_app.py')) {
        details.scripts.push({ name: 'streamlit run', command: 'streamlit run streamlit_app.py' });
      }

      // Standard python scripts
      for (const file of ['main.py', 'app.py', 'server.py', 'run.py', 'api.py', 'bot.py']) {
        if (entries.includes(file)) {
          const cmd = `${pyBin} ${file}`;
          if (!details.scripts.some(s => s.command === cmd)) {
            details.scripts.push({ name: `run ${file}`, command: cmd });
          }
        }
      }

      // Poetry
      if (entries.includes('poetry.lock')) {
        details.scripts.push({ name: 'poetry run', command: 'poetry run python main.py' });
      }
    }

    // 4. PHP / Laravel (artisan, composer.json, index.php)
    const hasArtisan = entries.includes('artisan');
    const hasComposer = entries.includes('composer.json');
    const hasIndexPhp = entries.includes('index.php') || fs.existsSync(path.join(dirPath, 'public', 'index.php'));

    if (hasArtisan || hasComposer || hasIndexPhp) {
      details.isProject = true;
      const phpScripts = [];

      if (hasArtisan) {
        details.projectType = 'PHP (Laravel)';
        phpScripts.push({ name: 'php artisan serve', command: 'php artisan serve' });
        phpScripts.push({ name: 'php artisan migrate', command: 'php artisan migrate' });
        phpScripts.push({ name: 'php artisan queue:work', command: 'php artisan queue:work' });
      } else if (hasComposer) {
        if (details.projectType === 'Folder') details.projectType = 'PHP';
        try {
          const compPkg = JSON.parse(await fsp.readFile(path.join(dirPath, 'composer.json'), 'utf-8'));
          if (compPkg.scripts) {
            for (const s of ['start', 'dev', 'serve', 'test']) {
              if (compPkg.scripts[s]) {
                phpScripts.push({ name: `composer ${s}`, command: `composer run ${s}` });
              }
            }
          }
        } catch {}
        if (phpScripts.length === 0) {
          if (fs.existsSync(path.join(dirPath, 'public', 'index.php'))) {
            phpScripts.push({ name: 'php server (public)', command: 'php -S localhost:8000 -t public' });
          } else if (entries.includes('index.php')) {
            phpScripts.push({ name: 'php server', command: 'php -S localhost:8000' });
          }
        }
      } else if (hasIndexPhp) {
        if (details.projectType === 'Folder') details.projectType = 'PHP';
        phpScripts.push({ name: 'php server', command: 'php -S localhost:8000' });
      }

      // Prepend PHP scripts so backend commands (artisan serve) take precedence over frontend asset watchers (e.g. Vite dev)
      details.scripts.unshift(...phpScripts);
    }

    // 4. Docker Compose
    if (entries.includes('docker-compose.yml') || entries.includes('compose.yaml')) {
      details.scripts.push({ name: 'docker up', command: 'docker compose up' });
    }

    // 5. Makefile
    if (entries.includes('Makefile')) {
      details.scripts.push({ name: 'make', command: 'make' });
    }

    // 6. Monorepo / Subfolder auto-detection: if no root scripts found, scan subfolders (e.g. backend, frontend, apps, packages)
    if (details.scripts.length === 0) {
      const backendSubScripts = [];
      const frontendSubScripts = [];

      const inspectSubDir = async (subName, targetDir) => {
        try {
          const subEntries = await fsp.readdir(targetDir);
          
          // 1. Laravel artisan
          if (subEntries.includes('artisan')) {
            backendSubScripts.push({
              name: `${subName}: php artisan serve`,
              command: 'php artisan serve',
              cwd: targetDir
            });
            backendSubScripts.push({
              name: `${subName}: php artisan migrate`,
              command: 'php artisan migrate',
              cwd: targetDir
            });
          }

          // 2. Python manage.py
          if (subEntries.includes('manage.py')) {
            backendSubScripts.push({
              name: `${subName}: python manage.py runserver`,
              command: 'python manage.py runserver',
              cwd: targetDir
            });
          }

          // 3. Rust Cargo.toml
          if (subEntries.includes('Cargo.toml')) {
            backendSubScripts.push({
              name: `${subName}: cargo run`,
              command: 'cargo run',
              cwd: targetDir
            });
          }

          // 4. Node.js package.json
          if (subEntries.includes('package.json')) {
            try {
              const subPkg = JSON.parse(await fsp.readFile(path.join(targetDir, 'package.json'), 'utf-8'));
              if (subPkg.scripts) {
                const isBackendDir = /backend|server|api/i.test(subName);
                for (const s of ['server', 'dev', 'start', 'serve', 'build']) {
                  if (subPkg.scripts[s]) {
                    const item = {
                      name: `${subName}: npm run ${s}`,
                      command: `npm run ${s}`,
                      cwd: targetDir
                    };
                    if (isBackendDir || s === 'server') {
                      backendSubScripts.push(item);
                    } else {
                      frontendSubScripts.push(item);
                    }
                  }
                }
              }
            } catch {}
          }
        } catch {}
      };

      for (const entry of entries) {
        if (IGNORED_NAMES.has(entry) || entry.startsWith('.')) continue;
        const subPath = path.join(dirPath, entry);
        try {
          const st = await fsp.stat(subPath);
          if (st.isDirectory()) {
            await inspectSubDir(entry, subPath);

            // Also inspect nested subfolders (e.g. frontend/Evac_RouteWeb, frontend/Evac_RouteMobile, apps/web)
            const lower = entry.toLowerCase();
            if (lower === 'frontend' || lower === 'apps' || lower === 'packages' || lower === 'services' || lower === 'modules') {
              const nested = await fsp.readdir(subPath);
              for (const nest of nested) {
                if (IGNORED_NAMES.has(nest) || nest.startsWith('.')) continue;
                const nestPath = path.join(subPath, nest);
                try {
                  const nestSt = await fsp.stat(nestPath);
                  if (nestSt.isDirectory()) {
                    await inspectSubDir(nest, nestPath);
                  }
                } catch {}
              }
            }
          }
        } catch {}
      }

      // Prioritize backend scripts first, followed by frontend scripts
      details.scripts.push(...backendSubScripts, ...frontendSubScripts);
      if (details.scripts.length > 0) {
        details.isProject = true;
        if (details.projectType === 'Folder') {
          details.projectType = 'Fullstack / Monorepo';
        }
      }
    }

    // Set default script if available
    if (details.scripts.length > 0) {
      details.defaultScript = details.scripts[0].command;
    }

    // Collect discovered subfolders for custom command targeting
    const discoveredSubs = [];
    for (const entry of entries) {
      if (IGNORED_NAMES.has(entry) || entry.startsWith('.')) continue;
      const subPath = path.join(dirPath, entry);
      try {
        const st = await fsp.stat(subPath);
        if (st.isDirectory()) {
          discoveredSubs.push(entry);
          const lower = entry.toLowerCase();
          if (['frontend', 'apps', 'packages', 'services', 'modules'].includes(lower)) {
            const nested = await fsp.readdir(subPath);
            for (const nest of nested) {
              if (IGNORED_NAMES.has(nest) || nest.startsWith('.')) continue;
              const nestPath = path.join(subPath, nest);
              const nestSt = await fsp.stat(nestPath);
              if (nestSt.isDirectory()) {
                discoveredSubs.push(`${entry}/${nest}`);
              }
            }
          }
        }
      } catch {}
    }
    details.subfolders = discoveredSubs;

    return { success: true, details };
  } catch (err) {
    return { success: false, error: err.message, details };
  }
}

// Browse directory contents
async function browseDirectory(targetPath, maxItems = 120, showHidden = 'projects', projectsOnly = true) {
  try {
    const entries = await fsp.readdir(targetPath, { withFileTypes: true });
    const folders = [];
    const files = [];

    const roots = await getRoots();
    const isRoot = roots.some(r => {
      if (!r.path) return false;
      const normT = path.normalize(targetPath).toLowerCase().replace(/[\\\/]+$/, '');
      const normR = path.normalize(r.path).toLowerCase().replace(/[\\\/]+$/, '');
      return normT === normR;
    });

    for (const entry of entries) {
      if (IGNORED_NAMES.has(entry.name) || entry.name.startsWith('$')) {
        continue;
      }

      // Dotfiles rule:
      // 'none': hide everywhere
      // 'all' / true: show everywhere
      // 'projects' / false (default): hide at root, allow inside projects
      if (entry.name.startsWith('.')) {
        if (showHidden === 'none') {
          continue;
        }
        if ((showHidden === 'projects' || showHidden === 'false' || showHidden === false) && isRoot) {
          continue;
        }
      }

      const fullPath = path.join(targetPath, entry.name);

      if (entry.isDirectory()) {
        const { isProject, projectType, projectIcon } = await inspectDirectory(fullPath);

        // Projects-Only mode at OS root: only include detected coding projects
        if (projectsOnly && isRoot && !isProject) {
          continue;
        }

        folders.push({
          id: fullPath,
          name: entry.name,
          path: fullPath,
          type: isProject ? 'project' : 'directory',
          isProject,
          projectType,
          projectIcon,
          hasChildren: true
        });
      } else if (entry.isFile()) {
        // Projects-Only mode at OS root: skip loose files
        if (projectsOnly && isRoot) {
          continue;
        }

        if (files.length < 50) {
          const ext = path.extname(entry.name).toLowerCase();
          files.push({
            id: fullPath,
            name: entry.name,
            path: fullPath,
            type: 'file',
            ext,
            hasChildren: false
          });
        }
      }
    }

    // Sort: Projects first, then folders, then files
    folders.sort((a, b) => {
      if (a.isProject && !b.isProject) return -1;
      if (!a.isProject && b.isProject) return 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });

    files.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

    const combined = [...folders, ...files].slice(0, maxItems);
    return { success: true, path: targetPath, items: combined, totalFolders: folders.length, totalFiles: files.length, isRoot };
  } catch (err) {
    return { success: false, error: err.message, path: targetPath, items: [] };
  }
}

// Search across Windows & Ubuntu roots
async function searchPaths(query, showHidden = 'projects', projectsOnly = true) {
  if (!query || query.trim().length < 2) return [];
  const q = query.trim().toLowerCase();
  const roots = await getRoots();
  const results = [];

  for (const root of roots) {
    if (root.disabled) continue;
    try {
      const entries = await fsp.readdir(root.path, { withFileTypes: true });
      for (const entry of entries) {
        if (IGNORED_NAMES.has(entry.name)) continue;
        if (entry.name.startsWith('.') && (showHidden === 'none' || showHidden === 'projects' || showHidden === 'false' || showHidden === false)) continue;

        if (entry.name.toLowerCase().includes(q)) {
          const fullPath = path.join(root.path, entry.name);
          const { isProject, projectType, projectIcon } = entry.isDirectory() ? await inspectDirectory(fullPath) : {};

          if (projectsOnly && !isProject) continue;

          results.push({
            id: fullPath,
            name: entry.name,
            path: fullPath,
            os: root.os,
            type: entry.isDirectory() ? (isProject ? 'project' : 'directory') : 'file',
            isProject: !!isProject,
            projectType,
            projectIcon
          });
          if (results.length >= 25) break;
        }
      }
    } catch {}
  }

  return results;
}

// Run terminal or command (groups tabs in single Windows Terminal window via wt.exe -w 0 new-tab)
function runTerminal(targetPath, command, cwd = null, customTitle = null) {
  return new Promise((resolve) => {
    try {
      const workingDir = cwd || targetPath;
      const isWsl = isWslPath(workingDir);
      const projName = customTitle || path.basename(workingDir) || 'Terminal';

      if (isWsl) {
        // --- UBUNTU (WSL) ---
        const linuxPath = toLinuxPath(workingDir);
        const tabTitle = `${projName} (WSL)`;

        if (command) {
          // Dev server command in Ubuntu WSL tab
          const wtArgs = [
            '-w', '0', 'new-tab',
            '--title', tabTitle,
            'wsl.exe', '-d', 'Ubuntu', '--cd', linuxPath, 'bash', '-ic', `${command}; exec bash`
          ];
          const p = spawn('wt.exe', wtArgs, { detached: true, stdio: 'ignore' });
          p.on('error', () => {
            spawn('cmd.exe', ['/c', 'start', `"${tabTitle}"`, 'wsl.exe', '-d', 'Ubuntu', '--cd', linuxPath, 'bash', '-ic', `${command}; exec bash`], {
              detached: true,
              stdio: 'ignore'
            }).unref();
          });
          p.unref();
        } else {
          // Interactive Ubuntu WSL tab grouped in single Windows Terminal window
          const wtArgs = [
            '-w', '0', 'new-tab',
            '--title', tabTitle,
            'wsl.exe', '-d', 'Ubuntu', '--cd', linuxPath
          ];
          const p = spawn('wt.exe', wtArgs, { detached: true, stdio: 'ignore' });
          p.on('error', () => {
            spawn('cmd.exe', ['/c', 'start', `"${tabTitle}"`, 'wsl.exe', '-d', 'Ubuntu', '--cd', linuxPath], {
              detached: true,
              stdio: 'ignore'
            }).unref();
          });
          p.unref();
        }
      } else {
        // --- WINDOWS (PowerShell) ---
        const tabTitle = `${projName}`;

        if (command) {
          // Dev server command in Windows PowerShell tab
          const wtArgs = [
            '-w', '0', 'new-tab',
            '--title', tabTitle,
            '-d', workingDir,
            'powershell.exe', '-NoExit', '-Command', command
          ];
          const p = spawn('wt.exe', wtArgs, { detached: true, stdio: 'ignore' });
          p.on('error', () => {
            spawn('cmd.exe', ['/c', 'start', `"${tabTitle}"`, '/d', workingDir, 'powershell.exe', '-NoExit', '-Command', command], {
              detached: true,
              stdio: 'ignore'
            }).unref();
          });
          p.unref();
        } else {
          // Interactive PowerShell tab grouped in single Windows Terminal window
          const wtArgs = [
            '-w', '0', 'new-tab',
            '--title', tabTitle,
            '-d', workingDir,
            'powershell.exe', '-NoExit'
          ];
          const p = spawn('wt.exe', wtArgs, { detached: true, stdio: 'ignore' });
          p.on('error', () => {
            spawn('cmd.exe', ['/c', 'start', `"${tabTitle}"`, '/d', workingDir, 'powershell.exe', '-NoExit'], {
              detached: true,
              stdio: 'ignore'
            }).unref();
          });
          p.unref();
        }
      }
      resolve({ success: true, message: command ? `Started in Terminal Tab: ${command}` : `Opened "${projName}" in Terminal tab` });
    } catch (err) {
      resolve({ success: false, error: err.message });
    }
  });
}

// Launch desktop actions (VS Code, Explorer, Terminal)
function launchAction(action, targetPath, customTitle = null) {
  return new Promise((resolve) => {
    try {
      const isWsl = isWslPath(targetPath);
      const linuxPath = isWsl ? toLinuxPath(targetPath) : null;

      switch (action) {
        case 'vscode': {
          if (isWsl && linuxPath) {
            // In WSL: run `code .` inside Ubuntu at the target directory
            const p = spawn('wsl.exe', ['-d', 'Ubuntu', '--cd', linuxPath, 'code', '.'], {
              detached: true,
              stdio: 'ignore'
            });
            p.on('error', () => {
              spawn('cmd.exe', ['/c', 'code', targetPath], { detached: true, stdio: 'ignore' }).unref();
            });
            p.unref();
          } else {
            // In Windows: run `code .` with working directory set to targetPath
            const p = spawn('cmd.exe', ['/c', 'code', '.'], {
              cwd: targetPath,
              detached: true,
              stdio: 'ignore'
            });
            p.on('error', () => {
              spawn('cmd.exe', ['/c', 'code', targetPath], { detached: true, stdio: 'ignore' }).unref();
            });
            p.unref();
          }
          return resolve({ success: true, message: 'Opened in VS Code' });
        }
        case 'explorer': {
          let winPath = targetPath;
          if (winPath.startsWith('/') || winPath.startsWith('\\home')) {
            const clean = winPath.replace(/^\/+/, '').replace(/\\+/g, '/');
            winPath = `\\\\wsl.localhost\\Ubuntu\\${clean.replace(/\//g, '\\')}`;
          }

          if (!/^[a-zA-Z]:[\\\/]?$/.test(winPath)) {
            winPath = winPath.replace(/[\\\/]+$/, '');
          }

          let isFile = false;
          try {
            const stat = fs.statSync(winPath);
            isFile = stat.isFile();
          } catch {}

          if (isFile) {
            // Reveal and select file in Windows File Explorer
            const p = spawn('powershell.exe', ['-NoProfile', '-Command', `Start-Process explorer.exe -ArgumentList '/select,\`"${winPath}\`"'`], {
              detached: true,
              stdio: 'ignore'
            });
            p.on('error', () => {
              spawn('rundll32.exe', ['url.dll,FileProtocolHandler', path.dirname(winPath)], { detached: true, stdio: 'ignore' }).unref();
            });
            p.unref();
          } else {
            // Open directory in Windows File Explorer via rundll32 FileProtocolHandler (instant, handles Windows and WSL UNC paths)
            const p = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', winPath], {
              detached: true,
              stdio: 'ignore'
            });
            p.on('error', () => {
              spawn('powershell.exe', ['-NoProfile', '-Command', `Start-Process explorer.exe -ArgumentList '${winPath.replace(/'/g, "''")}'`], {
                detached: true,
                stdio: 'ignore'
              }).unref();
            });
            p.unref();
          }

          return resolve({ success: true, message: 'Opened in File Explorer' });
        }
        case 'terminal':
          return runTerminal(targetPath, null, null, customTitle).then(resolve);
        default:
          return resolve({ success: false, error: 'Unknown action' });
      }
    } catch (err) {
      resolve({ success: false, error: err.message });
    }
  });
}

// ==========================================
// IN-APP FILE CONTENT INSPECTOR
// ==========================================

async function getFileContent(targetPath) {
  try {
    const stats = await fsp.stat(targetPath);
    const ext = path.extname(targetPath).toLowerCase();
    const name = path.basename(targetPath);

    const isImage = ['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.ico'].includes(ext);
    const isBinaryExt = ['.exe', '.dll', '.bin', '.zip', '.tar', '.gz', '.7z', '.pdf', '.docx', '.xlsx', '.sqlite', '.db'].includes(ext);

    if (isImage) {
      if (ext === '.svg') {
        const svgContent = await fsp.readFile(targetPath, 'utf-8');
        return {
          success: true,
          name,
          path: targetPath,
          ext,
          size: stats.size,
          isImage: true,
          content: svgContent
        };
      }
      const buffer = await fsp.readFile(targetPath);
      const mime = MIME_TYPES[ext] || 'image/png';
      const dataUrl = `data:${mime};base64,${buffer.toString('base64')}`;
      return {
        success: true,
        name,
        path: targetPath,
        ext,
        size: stats.size,
        isImage: true,
        dataUrl
      };
    }

    if (isBinaryExt || stats.size > 2 * 1024 * 1024) {
      return {
        success: true,
        name,
        path: targetPath,
        ext,
        size: stats.size,
        isBinary: true,
        message: stats.size > 2 * 1024 * 1024 ? 'File is too large to preview (>2MB)' : 'Binary file format'
      };
    }

    const content = await fsp.readFile(targetPath, 'utf-8');
    const lines = content.split('\n').length;

    return {
      success: true,
      name,
      path: targetPath,
      ext,
      size: stats.size,
      lines,
      content,
      isImage: false,
      isBinary: false
    };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// ==========================================
// ==========================================
// MULTI-PROJECT IN-APP DEV SERVER MANAGER
// ==========================================

const activeServers = new Map(); // projectKey -> { child, info, logs: [] }
const sseClients = new Set();

function normalizePathKey(p) {
  if (!p) return '';
  return path.normalize(p).toLowerCase().replace(/[\\\/]+$/, '');
}

function broadcastToClients(data) {
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(msg);
    } catch {
      sseClients.delete(client);
    }
  }
}

function getActiveServersSummary() {
  const list = [];
  for (const [key, item] of activeServers.entries()) {
    list.push({
      key,
      ...item.info
    });
  }
  return list;
}

function startDevServerProcess(targetPath, command, cwd = null, customName = null) {
  let workingDir = cwd || targetPath;
  let cmd = (command || 'npm run dev').trim();

  // 1. Support prefix notation e.g. "backend: php artisan serve"
  if (cmd.includes(':')) {
    const colonIdx = cmd.indexOf(':');
    const prefix = cmd.slice(0, colonIdx).trim();
    const rest = cmd.slice(colonIdx + 1).trim();
    if (prefix && rest && !prefix.includes(' ')) {
      const candidate = path.join(targetPath, prefix);
      if (fs.existsSync(candidate)) {
        try {
          if (fs.statSync(candidate).isDirectory()) {
            workingDir = candidate;
            cmd = rest;
          }
        } catch {}
      }
    }
  }

  // 2. Auto-align directory if target executable or manifest is in a subfolder
  try {
    if (cmd.includes('artisan') && !fs.existsSync(path.join(workingDir, 'artisan'))) {
      if (fs.existsSync(path.join(workingDir, 'backend', 'artisan'))) {
        workingDir = path.join(workingDir, 'backend');
      } else {
        const subs = fs.readdirSync(workingDir);
        for (const s of subs) {
          const subP = path.join(workingDir, s);
          if (fs.existsSync(path.join(subP, 'artisan'))) {
            workingDir = subP;
            break;
          }
        }
      }
    } else if (/^(npm|yarn|pnpm|bun|vite)\b/.test(cmd) && !fs.existsSync(path.join(workingDir, 'package.json'))) {
      if (fs.existsSync(path.join(workingDir, 'frontend', 'package.json'))) {
        workingDir = path.join(workingDir, 'frontend');
      } else if (fs.existsSync(path.join(workingDir, 'backend', 'package.json'))) {
        workingDir = path.join(workingDir, 'backend');
      } else {
        const subs = fs.readdirSync(workingDir);
        for (const s of subs) {
          const subP = path.join(workingDir, s);
          if (fs.existsSync(path.join(subP, 'package.json'))) {
            workingDir = subP;
            break;
          }
        }
      }
    } else if (cmd.includes('manage.py') && !fs.existsSync(path.join(workingDir, 'manage.py'))) {
      if (fs.existsSync(path.join(workingDir, 'backend', 'manage.py'))) {
        workingDir = path.join(workingDir, 'backend');
      } else {
        const subs = fs.readdirSync(workingDir);
        for (const s of subs) {
          const subP = path.join(workingDir, s);
          if (fs.existsSync(path.join(subP, 'manage.py'))) {
            workingDir = subP;
            break;
          }
        }
      }
    }
  } catch {}

  const projectKey = normalizePathKey(targetPath);
  const isWsl = isWslPath(workingDir);
  const projectName = customName || path.basename(targetPath) || 'Server';

  // Stop any currently running instance for THIS project before restarting
  stopDevServerProcess(targetPath);

  const serverInfo = {
    id: projectKey,
    projectPath: targetPath,
    workingDir,
    projectName,
    command: cmd,
    startTime: Date.now(),
    os: isWsl ? 'ubuntu' : 'windows'
  };

  const serverEntry = {
    child: null,
    info: serverInfo,
    logs: []
  };

  activeServers.set(projectKey, serverEntry);

  const addLog = (entry) => {
    const logItem = {
      ...entry,
      projectId: projectKey,
      projectName,
      timestamp: new Date().toISOString()
    };
    serverEntry.logs.push(logItem);
    if (serverEntry.logs.length > 1500) serverEntry.logs.shift();
    broadcastToClients({ type: 'log', ...logItem });
  };

  addLog({
    type: 'status',
    status: 'starting',
    text: `🚀 [${projectName}] Starting: ${cmd}\n📂 Directory: ${workingDir} [${isWsl ? 'Ubuntu WSL' : 'Windows'}]\n`
  });

  let child;
  if (isWsl) {
    const linuxPath = toLinuxPath(workingDir);
    child = spawn('wsl.exe', ['-d', 'Ubuntu', '--cd', linuxPath, 'bash', '-c', cmd], {
      detached: false
    });
  } else {
    child = spawn(cmd, {
      cwd: workingDir,
      shell: true,
      detached: false
    });
  }

  serverEntry.child = child;

  child.stdout.on('data', (chunk) => {
    addLog({ type: 'stdout', text: chunk.toString() });
  });

  child.stderr.on('data', (chunk) => {
    addLog({ type: 'stderr', text: chunk.toString() });
  });

  child.on('error', (err) => {
    addLog({ type: 'error', text: `❌ [${projectName}] Failed to start: ${err.message}\n` });
    activeServers.delete(projectKey);
    broadcastToClients({ type: 'status', running: false, projectId: projectKey, servers: getActiveServersSummary() });
  });

  child.on('close', (code) => {
    addLog({ type: 'exit', code, text: `\n⏹️ [${projectName}] Process exited with code ${code}\n` });
    activeServers.delete(projectKey);
    broadcastToClients({ type: 'status', running: false, projectId: projectKey, servers: getActiveServersSummary() });
  });

  broadcastToClients({ type: 'status', running: true, projectId: projectKey, info: serverInfo, servers: getActiveServersSummary() });

  return { success: true, message: `Server started for ${projectName} (${cmd})`, info: serverInfo, servers: getActiveServersSummary() };
}

function stopDevServerProcess(targetPath = null) {
  if (!targetPath || targetPath === 'all') {
    // Stop all active servers
    let count = 0;
    for (const [key, item] of activeServers.entries()) {
      try {
        if (process.platform === 'win32' && item.child && item.child.pid) {
          spawn('taskkill', ['/pid', item.child.pid.toString(), '/T', '/F']);
        } else if (item.child) {
          item.child.kill('SIGTERM');
        }
      } catch {}
      count++;
    }
    activeServers.clear();
    broadcastToClients({ type: 'status', servers: [] });
    return { success: true, message: `Stopped ${count} server(s)`, servers: [] };
  }

  const projectKey = normalizePathKey(targetPath);
  const item = activeServers.get(projectKey);
  if (item && item.child) {
    try {
      if (process.platform === 'win32' && item.child.pid) {
        spawn('taskkill', ['/pid', item.child.pid.toString(), '/T', '/F']);
      } else {
        item.child.kill('SIGTERM');
      }
    } catch {}
    activeServers.delete(projectKey);
    broadcastToClients({
      type: 'log',
      projectId: projectKey,
      projectName: item.info.projectName,
      type: 'status',
      status: 'stopped',
      text: `\n🛑 [${item.info.projectName}] Server stopped by user\n`
    });
    broadcastToClients({ type: 'status', running: false, projectId: projectKey, servers: getActiveServersSummary() });
    return { success: true, message: `Server stopped for ${item.info.projectName}`, servers: getActiveServersSummary() };
  }

  return { success: true, message: 'No active server for this project', servers: getActiveServersSummary() };
}

// ==========================================
// 1. DUAL-OS PATH TRANSLATOR
// ==========================================
function translatePath(targetPath) {
  if (!targetPath) return { success: false, error: 'Path is required' };
  const isWsl = isWslPath(targetPath);
  let linuxPath = '';
  let winUnc = '';
  let winDrivePath = '';
  let vscodeUri = '';

  if (isWsl) {
    linuxPath = toLinuxPath(targetPath);
    const cleanLinux = linuxPath.replace(/^\/+/, '').replace(/\//g, '\\');
    winUnc = `\\\\wsl.localhost\\Ubuntu\\${cleanLinux}`;
    vscodeUri = `vscode://vscode-remote/wsl+Ubuntu${linuxPath.startsWith('/') ? linuxPath : '/' + linuxPath}`;
    const mntMatch = linuxPath.match(/^\/mnt\/([a-zA-Z])\/(.*)/);
    if (mntMatch) {
      const driveLetter = mntMatch[1].toUpperCase();
      winDrivePath = `${driveLetter}:\\${mntMatch[2].replace(/\//g, '\\')}`;
    } else {
      winDrivePath = winUnc;
    }
  } else {
    winDrivePath = path.normalize(targetPath);
    winUnc = winDrivePath;
    const driveMatch = winDrivePath.match(/^([a-zA-Z]):\\(.*)/);
    if (driveMatch) {
      const driveLetter = driveMatch[1].toLowerCase();
      linuxPath = `/mnt/${driveLetter}/${driveMatch[2].replace(/\\/g, '/')}`;
    } else {
      linuxPath = targetPath.replace(/\\/g, '/');
    }
    const cleanSlash = winDrivePath.replace(/\\/g, '/');
    vscodeUri = `vscode://file/${cleanSlash.startsWith('/') ? cleanSlash : '/' + cleanSlash}`;
  }

  return {
    success: true,
    isWsl,
    linuxPath,
    winUnc,
    winDrivePath,
    vscodeUri
  };
}

// ==========================================
// 2. GIT STATUS SERVICE (15s In-Memory Cache)
// ==========================================
const gitStatusCache = new Map();

async function getGitStatus(targetPath) {
  if (!targetPath) return { success: false, error: 'Path is required' };
  const cacheKey = targetPath.toLowerCase().replace(/[\\\/]+$/, '');
  const now = Date.now();
  if (gitStatusCache.has(cacheKey)) {
    const entry = gitStatusCache.get(cacheKey);
    if (now - entry.timestamp < 15000) {
      return entry.data;
    }
  }

  const isWsl = isWslPath(targetPath);
  const gitFolder = path.join(targetPath, '.git');

  try {
    if (!fs.existsSync(gitFolder)) {
      const res = { success: true, isGit: false };
      gitStatusCache.set(cacheKey, { timestamp: now, data: res });
      return res;
    }
  } catch {
    return { success: true, isGit: false };
  }

  return new Promise((resolve) => {
    let cmd = '';
    let args = [];
    if (isWsl) {
      const linuxPath = toLinuxPath(targetPath);
      cmd = 'wsl.exe';
      args = ['-d', 'Ubuntu', '--cd', linuxPath, 'git', 'status', '--porcelain=v1', '-b'];
    } else {
      cmd = 'git.exe';
      args = ['-C', targetPath, 'status', '--porcelain=v1', '-b'];
    }

    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', d => { stdout += d.toString(); });
    p.stderr.on('data', d => { stderr += d.toString(); });

    const timeout = setTimeout(() => {
      try { p.kill(); } catch {}
      const fallback = { success: true, isGit: true, branch: 'git', isClean: true, dirtyCount: 0 };
      resolve(fallback);
    }, 4000);

    p.on('close', (code) => {
      clearTimeout(timeout);
      if (code !== 0) {
        const fallback = { success: true, isGit: false, error: stderr.trim() };
        resolve(fallback);
        return;
      }

      const lines = stdout.split('\n').map(l => l.replace(/\r$/, '')).filter(l => l.trim().length > 0);
      let branch = 'unknown';
      let ahead = 0;
      let behind = 0;
      const dirtyFiles = [];

      for (const line of lines) {
        if (line.trim().startsWith('##')) {
          const branchMatch = line.trim().match(/^##\s+([^.\s]+)/);
          if (branchMatch) branch = branchMatch[1];
          const aheadMatch = line.match(/ahead\s+(\d+)/);
          if (aheadMatch) ahead = parseInt(aheadMatch[1], 10);
          const behindMatch = line.match(/behind\s+(\d+)/);
          if (behindMatch) behind = parseInt(behindMatch[1], 10);
        } else {
          // In porcelain v1, format is XY <path>
          const status = (line.length >= 2 ? line.slice(0, 2).trim() : 'M') || 'M';
          const file = line.length >= 3 ? line.slice(3).trim() : line.trim();
          dirtyFiles.push({ status, file });
        }
      }

      const aheadBehind = (ahead === 0 && behind === 0) ? 'Up to date' : `Ahead ${ahead}, Behind ${behind}`;
      const res = {
        success: true,
        isGit: true,
        branch,
        status: dirtyFiles.length === 0 ? 'Clean' : 'Modified',
        isClean: dirtyFiles.length === 0,
        dirtyCount: dirtyFiles.length,
        uncommittedCount: dirtyFiles.length,
        ahead,
        behind,
        aheadBehind,
        dirtyFiles: dirtyFiles.slice(0, 50),
        files: dirtyFiles.map(d => ({ status: d.status, path: d.file }))
      };
      gitStatusCache.set(cacheKey, { timestamp: now, data: res });
      resolve(res);
    });

    p.on('error', () => {
      clearTimeout(timeout);
      resolve({ success: true, isGit: false });
    });
  });
}

// ==========================================
// 3. ACTIVE DEV SERVERS & PORT MONITOR
// ==========================================
function scanWslListeningPorts() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve([]);
    exec('wsl.exe -d Ubuntu sh -c "ss -tlpn 2>/dev/null"', { windowsHide: true, timeout: 3500 }, (err, stdout) => {
      if (err || !stdout) return resolve([]);
      const wslPorts = [];
      const lines = stdout.split('\n');
      for (const line of lines) {
        if (!line.includes('LISTEN')) continue;
        const parts = line.trim().split(/\s+/);
        if (parts.length < 4) continue;
        const localAddr = parts[3];
        const lastColon = localAddr.lastIndexOf(':');
        if (lastColon === -1) continue;
        const port = parseInt(localAddr.slice(lastColon + 1), 10);
        if (!port || port === 7337) continue;

        let pid = null;
        const pidMatch = line.match(/pid=(\d+)/);
        if (pidMatch) {
          pid = parseInt(pidMatch[1], 10);
        }

        let procName = null;
        const procMatch = line.match(/users:\(\("([^"]+)"/);
        if (procMatch) {
          procName = procMatch[1];
        }

        wslPorts.push({
          port,
          pid,
          procName,
          address: localAddr
        });
      }
      resolve(wslPorts);
    });
  });
}

async function getActiveListeningPorts(targetPath = null) {
  const projectPorts = new Set();
  if (targetPath) {
    try {
      const envFiles = [
        path.join(targetPath, '.env'),
        path.join(targetPath, '.env.local'),
        path.join(targetPath, 'backend', '.env'),
        path.join(targetPath, 'frontend', '.env')
      ];
      for (const envF of envFiles) {
        if (fs.existsSync(envF)) {
          const content = fs.readFileSync(envF, 'utf8');
          for (const line of content.split('\n')) {
            const t = line.trim();
            if (t.startsWith('#') || !t.includes('=')) continue;
            const parts = t.split('=');
            const k = parts[0].trim().toUpperCase();
            const val = parts.slice(1).join('=').trim().replace(/^["']|["']$/g, '');
            if (k.includes('PORT') || k.includes('URL')) {
              const num = parseInt(val, 10);
              if (num > 0 && num < 65536) {
                projectPorts.add(num);
              } else {
                const urlMatch = val.match(/:(\d+)/);
                if (urlMatch) {
                  projectPorts.add(parseInt(urlMatch[1], 10));
                }
              }
            }
          }
        }
      }

      // Framework auto-detection (Vite, Next, Laravel, etc.)
      const checkDirs = [targetPath, path.join(targetPath, 'frontend'), path.join(targetPath, 'backend')];
      for (const d of checkDirs) {
        if (fs.existsSync(path.join(d, 'artisan'))) {
          projectPorts.add(8000);
          projectPorts.add(5173);
        }
        if (fs.existsSync(path.join(d, 'vite.config.ts')) || fs.existsSync(path.join(d, 'vite.config.js')) || fs.existsSync(path.join(d, 'vite.config.mjs'))) {
          projectPorts.add(5173);
          projectPorts.add(5174);
        }
        const pkgJson = path.join(d, 'package.json');
        if (fs.existsSync(pkgJson)) {
          try {
            const pkgRaw = fs.readFileSync(pkgJson, 'utf8');
            if (pkgRaw.includes('"vite"')) {
              projectPorts.add(5173);
              projectPorts.add(5174);
            }
            if (pkgRaw.includes('"next"') || pkgRaw.includes('"nuxt"')) {
              projectPorts.add(3000);
              projectPorts.add(3001);
            }
          } catch {}
        }
      }
    } catch {}
  }

  // Dual-OS Port Scanning: Windows netstat + WSL ss
  const [winStdout, wslPorts] = await Promise.all([
    new Promise((res) => {
      exec('netstat -ano -p tcp', { windowsHide: true }, (err, stdout) => {
        res(!err && stdout ? stdout : '');
      });
    }),
    scanWslListeningPorts()
  ]);

  const activePorts = [];

  // 1. Process Windows netstat output
  if (winStdout) {
    const lines = winStdout.split('\n');
    for (const line of lines) {
      if (!line.includes('LISTENING')) continue;
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 4) {
        const localAddr = parts[1];
        const pidStr = parts[parts.length - 1];
        const pid = parseInt(pidStr, 10) || null;
        const portMatch = localAddr.match(/:(\d+)$/);
        if (portMatch) {
          const port = parseInt(portMatch[1], 10);
          // PROTECTED PORT 7337: Workspace Tree internal daemon
          if (port === 7337) continue;

          const isProj = projectPorts.has(port);
          const isDevPort = isProj ||
                            (port >= 3000 && port <= 3010) ||
                            (port >= 5170 && port <= 5185) ||
                            (port >= 8000 && port <= 8090) ||
                            (port >= 19000 && port <= 19010) ||
                            port === 4000 || port === 4200;

          if (isDevPort && !activePorts.some(p => p.port === port)) {
            activePorts.push({
              port,
              pid,
              address: localAddr,
              name: isProj ? `Port ${port} (Project)` : `Port ${port}`,
              protocol: 'TCP',
              isProjectPort: isProj,
              projectName: isProj && targetPath ? path.basename(targetPath) : null,
              os: 'windows'
            });
          }
        }
      }
    }
  }

  // 2. Process WSL ss output
  for (const wp of wslPorts) {
    const port = wp.port;
    const isProj = projectPorts.has(port);
    const isDevPort = isProj ||
                      (port >= 3000 && port <= 3010) ||
                      (port >= 5170 && port <= 5185) ||
                      (port >= 8000 && port <= 8090) ||
                      (port >= 19000 && port <= 19010) ||
                      port === 4000 || port === 4200;

    if (isDevPort && !activePorts.some(p => p.port === port)) {
      activePorts.push({
        port,
        pid: wp.pid,
        address: wp.address,
        name: isProj ? `Port ${port} (Project)` : (wp.procName && wp.procName !== 'MainThread' ? `Port ${port} (${wp.procName})` : `Port ${port} [WSL]`),
        protocol: 'TCP',
        isProjectPort: isProj,
        projectName: isProj && targetPath ? path.basename(targetPath) : null,
        os: 'wsl'
      });
    }
  }

  const projectPortCount = activePorts.filter(p => p.isProjectPort).length;
  return { success: true, ports: activePorts, projectPortCount, internalServers: getActiveServersSummary() };
}

async function killPortProcess(targetPort, targetPid = null, osHint = null) {
  return new Promise((resolve) => {
    const portNum = parseInt(targetPort, 10);
    if (!portNum) return resolve({ success: false, error: 'Valid port required' });

    // Protect Port 7337
    if (portNum === 7337) {
      return resolve({
        success: false,
        error: "Port 7337 is Workspace Tree's internal daemon port and is protected. To quit Workspace Tree, use Settings or exit the application."
      });
    }

    if (osHint === 'wsl') {
      let cmd = `wsl.exe -d Ubuntu sh -c "fuser -k ${portNum}/tcp 2>/dev/null"`;
      if (targetPid) {
        cmd = `wsl.exe -d Ubuntu sh -c "kill -9 ${targetPid} 2>/dev/null; fuser -k ${portNum}/tcp 2>/dev/null"`;
      }
      exec(cmd, { windowsHide: true }, () => {
        resolve({ success: true, message: `Terminated WSL process on port ${portNum}` });
      });
      return;
    }

    if (targetPid) {
      exec(`taskkill /F /PID ${targetPid} /T`, { windowsHide: true }, (err) => {
        if (!err) return resolve({ success: true, message: `Terminated PID ${targetPid} on port ${portNum}` });
        killPortViaNetstat(portNum, resolve);
      });
    } else {
      killPortViaNetstat(portNum, resolve);
    }
  });
}

function killPortViaNetstat(portNum, resolve) {
  exec('netstat -ano -p tcp', { windowsHide: true }, (err, stdout) => {
    if (!err && stdout) {
      const lines = stdout.split('\n');
      for (const line of lines) {
        if (line.includes(`:${portNum} `) && line.includes('LISTENING')) {
          const parts = line.trim().split(/\s+/);
          const pid = parts[parts.length - 1];
          if (pid && pid !== '0') {
            try {
              exec(`taskkill /F /PID ${pid} /T`, { windowsHide: true });
            } catch {}
          }
        }
      }
    }
    try {
      exec(`wsl.exe -d Ubuntu sh -c "fuser -k ${portNum}/tcp 2>/dev/null"`, { windowsHide: true });
    } catch {}

    resolve({ success: true, message: `Attempted to stop server on port ${portNum}` });
  });
}

// ==========================================
// 4. STORAGE FOOTPRINT & ARTIFACT CLEANER
// ==========================================
const HEAVY_TARGET_NAMES = ['node_modules', '.cache', 'dist', 'build', '.next', 'vendor', '.venv', 'venv', 'target'];

async function getStorageFootprint(targetPath) {
  if (!targetPath) return { success: false, error: 'Path is required' };
  const isWsl = isWslPath(targetPath);
  const artifacts = [];

  try {
    const entries = await fsp.readdir(targetPath);
    for (const name of HEAVY_TARGET_NAMES) {
      if (!entries.includes(name)) continue;
      const artifactPath = path.join(targetPath, name);
      try {
        const st = await fsp.stat(artifactPath);
        if (st.isDirectory()) {
          artifacts.push({ name, path: artifactPath, formattedSize: '...' });
        }
      } catch {}
    }
  } catch (err) {
    return { success: false, error: err.message };
  }

  if (artifacts.length === 0) {
    return { success: true, artifacts: [] };
  }

  if (isWsl) {
    const linuxPath = toLinuxPath(targetPath);
    return new Promise((resolve) => {
      exec(`wsl.exe -d Ubuntu --cd "${linuxPath}" du -sh ${artifacts.map(a => `"${a.name}"`).join(' ')} 2>/dev/null`, { windowsHide: true }, (err, stdout) => {
        if (!err && stdout) {
          const lines = stdout.split('\n').filter(Boolean);
          for (const line of lines) {
            const parts = line.trim().split(/\s+/);
            if (parts.length >= 2) {
              const size = parts[0];
              const name = path.basename(parts[1]);
              const item = artifacts.find(a => a.name === name);
              if (item) item.formattedSize = size;
            }
          }
        }
        resolve({ success: true, artifacts });
      });
    });
  } else {
    return new Promise((resolve) => {
      const psCommands = artifacts.map(a => {
        const safe = a.path.replace(/'/g, "''");
        return `if (Test-Path '${safe}') { $s = (Get-ChildItem -LiteralPath '${safe}' -Recurse -Force -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum; [math]::Round($s / 1MB, 1).ToString() + 'M ' + '${a.name}' }`;
      }).join('; ');

      exec(`powershell.exe -NoProfile -Command "${psCommands}"`, { windowsHide: true }, (err, stdout) => {
        if (!err && stdout) {
          const lines = stdout.split('\n').map(l => l.trim()).filter(Boolean);
          for (const line of lines) {
            const parts = line.split(/\s+/);
            if (parts.length >= 2) {
              const size = parts[0];
              const name = parts[1];
              const item = artifacts.find(a => a.name === name);
              if (item) item.formattedSize = size;
            }
          }
        }
        resolve({ success: true, artifacts });
      });
    });
  }
}

async function cleanArtifacts(targetPath, targets = []) {
  if (!targetPath || !Array.isArray(targets) || targets.length === 0) {
    return { success: false, error: 'Valid path and targets required' };
  }

  const isWsl = isWslPath(targetPath);
  const deleted = [];
  const errors = [];

  for (const name of targets) {
    if (!HEAVY_TARGET_NAMES.includes(name)) continue;
    const itemPath = path.join(targetPath, name);

    try {
      if (isWsl) {
        const linuxPath = toLinuxPath(targetPath);
        await new Promise((resolve) => {
          exec(`wsl.exe -d Ubuntu --cd "${linuxPath}" rm -rf "${name}"`, { windowsHide: true }, (err) => {
            if (!err) deleted.push(name);
            else errors.push(`${name}: ${err.message}`);
            resolve();
          });
        });
      } else {
        await fsp.rm(itemPath, { recursive: true, force: true });
        deleted.push(name);
      }
    } catch (err) {
      errors.push(`${name}: ${err.message}`);
    }
  }

  return { success: true, deleted, errors };
}

// --- Conductor Stack & Pinned Projects Logic ---
const DATA_DIR = path.join(__dirname, 'data');
const PINNED_PROJECTS_FILE = path.join(DATA_DIR, 'pinned_projects.json');
const CONDUCTOR_SETTINGS_FILE = path.join(DATA_DIR, 'conductor_settings.json');

async function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    await fsp.mkdir(DATA_DIR, { recursive: true });
  }
}

async function getPinnedProjects() {
  await ensureDataDir();
  let pinned = [];
  if (fs.existsSync(PINNED_PROJECTS_FILE)) {
    try {
      pinned = JSON.parse(await fsp.readFile(PINNED_PROJECTS_FILE, 'utf-8'));
    } catch {}
  } else {
    // Seed default projects: workspace-tree itself and Automation if available
    const defaultCandidates = [
      __dirname,
      path.join(os.homedir(), 'Automation')
    ];
    for (const p of defaultCandidates) {
      if (fs.existsSync(p)) {
        pinned.push({
          path: p,
          name: path.basename(p),
          pinnedAt: Date.now()
        });
      }
    }
    await fsp.writeFile(PINNED_PROJECTS_FILE, JSON.stringify(pinned, null, 2), 'utf-8');
  }

  // Enrich each pinned item with live server status, ports, and detected stack
  const enriched = await Promise.all(pinned.map(async (item) => {
    const isWsl = isWslPath(item.path);
    const key = normalizePathKey(item.path);
    const isRunning = activeServers.has(key);
    const runningServer = activeServers.get(key);

    let stackInfo = null;
    let ports = [];
    try {
      const details = await getProjectDetails(item.path);
      if (details.success && details.details) {
        stackInfo = {
          projectType: details.details.projectType,
          subType: details.details.subType,
          scripts: details.details.scripts || [],
          defaultScript: details.details.defaultScript
        };
      }
    } catch {}

    try {
      const portRes = await getActiveListeningPorts(item.path);
      if (portRes && portRes.projectPorts) {
        ports = portRes.projectPorts.map(p => p.port);
      }
    } catch {}

    const archPath = path.join(item.path, 'ARCHITECTURE.md');
    const hasArch = fs.existsSync(archPath);

    return {
      id: key,
      path: item.path,
      name: item.name || path.basename(item.path),
      os: isWsl ? 'ubuntu' : 'windows',
      tags: item.tags || [],
      pinnedAt: item.pinnedAt || Date.now(),
      isRunning,
      activeCommand: runningServer ? runningServer.info.command : null,
      ports,
      stackInfo,
      hasArchitecture: hasArch
    };
  }));

  return enriched;
}

async function pinProject(targetPath, metadata = {}) {
  await ensureDataDir();
  let pinned = [];
  if (fs.existsSync(PINNED_PROJECTS_FILE)) {
    try {
      pinned = JSON.parse(await fsp.readFile(PINNED_PROJECTS_FILE, 'utf-8'));
    } catch {}
  }

  const normTarget = normalizePathKey(targetPath);
  const existingIdx = pinned.findIndex(p => normalizePathKey(p.path) === normTarget);

  const entry = {
    path: targetPath,
    name: metadata.name || path.basename(targetPath),
    tags: metadata.tags || [],
    pinnedAt: Date.now()
  };

  if (existingIdx >= 0) {
    pinned[existingIdx] = { ...pinned[existingIdx], ...entry };
  } else {
    pinned.push(entry);
  }

  await fsp.writeFile(PINNED_PROJECTS_FILE, JSON.stringify(pinned, null, 2), 'utf-8');
  return { success: true, message: `Pinned ${entry.name}`, project: entry };
}

async function unpinProject(targetPath) {
  await ensureDataDir();
  let pinned = [];
  if (fs.existsSync(PINNED_PROJECTS_FILE)) {
    try {
      pinned = JSON.parse(await fsp.readFile(PINNED_PROJECTS_FILE, 'utf-8'));
    } catch {}
  }

  const normTarget = normalizePathKey(targetPath);
  pinned = pinned.filter(p => normalizePathKey(p.path) !== normTarget);

  await fsp.writeFile(PINNED_PROJECTS_FILE, JSON.stringify(pinned, null, 2), 'utf-8');
  return { success: true, message: 'Unpinned project' };
}

async function profileStack(targetPath, forceRescan = false) {
  const archFile = path.join(targetPath, 'ARCHITECTURE.md');
  if (!forceRescan && fs.existsSync(archFile)) {
    try {
      const content = await fsp.readFile(archFile, 'utf-8');
      return { success: true, path: targetPath, content, exists: true, cached: true };
    } catch {}
  }

  // Attempt to invoke detect_stack.py
  const scriptCandidates = [
    path.join(os.homedir(), '.agents', 'skills', 'project-profiler', 'scripts', 'detect_stack.py'),
    path.join(os.homedir(), 'Automation', '.agents', 'skills', 'project-profiler', 'scripts', 'detect_stack.py')
  ];

  const detectPyPath = scriptCandidates.find(p => fs.existsSync(p));
  const isWsl = isWslPath(targetPath);

  if (detectPyPath) {
    try {
      await new Promise((resolve, reject) => {
        const cmd = `py -3 "${detectPyPath}" "${targetPath}"`;
        exec(cmd, { windowsHide: true }, (err, stdout) => {
          if (err) reject(err);
          else resolve(stdout);
        });
      });
      if (fs.existsSync(archFile)) {
        const content = await fsp.readFile(archFile, 'utf-8');
        return { success: true, path: targetPath, content, exists: true, generated: true };
      }
    } catch (err) {
      console.warn('detect_stack.py execution failed, falling back to internal inspector:', err.message);
    }
  }

  // Internal Fallback Profiler
  const details = await getProjectDetails(targetPath);
  const pType = details.details ? details.details.projectType : 'Unknown';
  const pSub = details.details ? details.details.subType : '';
  const scripts = details.details && details.details.scripts ? details.details.scripts.map(s => `\`${s.command}\``).join(', ') : 'None';

  const content = `# Project Architecture & Tech Stack: ${path.basename(targetPath)}

> **Notice for Coding Agents:** This file is the authoritative architectural blueprint for this codebase. Before proposing, adding, or modifying features, adhere to the technologies, patterns, and boundaries declared below.

---

## 1. Core Technology Stack

| Layer | Technology | Details |
|---|---|---|
| **Primary Type** | ${pType} | Subtype: ${pSub || 'General'} |
| **Scripts Discovered** | ${scripts} | Auto-detected from project manifests |
| **Platform** | ${isWsl ? 'Ubuntu WSL' : 'Windows'} | Target OS |

---

## 2. Architecture & Directory Boundaries
- **Project Root:** \`${targetPath}\`
- **Subfolders:** ${details.details && details.details.subfolders ? details.details.subfolders.map(f => `\`${f}/\``).join(', ') : 'None'}

---

## 3. Background Services & Daemons
- Automation runners available in \`scripts/dev.ps1\` and \`scripts/dev.sh\`.

---

## 4. Architectural Rules for Autonomous Agents
1. **Model the domain:** Define types and boundary contracts before writing feature logic.
2. **Never break working dev servers:** Free occupied ports cleanly before spawning replacements.
3. **Keep verification evidence:** Execute real runtime commands before claiming completion.
`;

  try {
    await fsp.writeFile(archFile, content, 'utf-8');
  } catch {}

  return { success: true, path: targetPath, content, exists: true, generated: true };
}

async function generateDevRunner(targetPath, customServices = null) {
  const scriptsDir = path.join(targetPath, 'scripts');
  if (!fs.existsSync(scriptsDir)) {
    await fsp.mkdir(scriptsDir, { recursive: true });
  }

  let services = customServices;
  if (!services || services.length === 0) {
    services = [];
    const details = await getProjectDetails(targetPath);
    const d = details.details || {};
    const pkgPath = path.join(targetPath, 'package.json');
    const artisanPath = path.join(targetPath, 'artisan');
    const pyManage = path.join(targetPath, 'manage.py');

    if (fs.existsSync(artisanPath)) {
      services.push({ name: 'Backend API', cmd: 'php', args: 'artisan serve --port=8000' });
      if (fs.existsSync(path.join(targetPath, 'config', 'reverb.php'))) {
        services.push({ name: 'Reverb WS', cmd: 'php', args: 'artisan reverb:start' });
      }
      services.push({ name: 'Queue Worker', cmd: 'php', args: 'artisan queue:listen' });
    }

    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(await fsp.readFile(pkgPath, 'utf-8'));
        const s = pkg.scripts || {};
        if (s.dev) services.push({ name: 'Frontend Dev', cmd: 'npm', args: 'run dev' });
        else if (s.start) services.push({ name: 'App Server', cmd: 'npm', args: 'start' });
      } catch {}
    }

    if (fs.existsSync(pyManage)) {
      services.push({ name: 'Django Server', cmd: 'python', args: 'manage.py runserver' });
    }

    if (services.length === 0 && d.scripts && d.scripts.length > 0) {
      services.push({ name: d.scripts[0].name, cmd: d.scripts[0].command, args: '' });
    }
    if (services.length === 0) {
      services.push({ name: 'Dev Server', cmd: 'npm', args: 'run dev' });
    }
  }

  // 1. Generate scripts/dev.ps1
  const ps1Lines = [
    '# Generated by Workspace Tree Conductor Stack',
    'Write-Host "🚀 Starting Local Dev Stack for ' + path.basename(targetPath) + '..." -ForegroundColor Cyan',
    '',
    '$processes = @()',
    '',
    'function Start-DevService($name, $cmd, $args) {',
    '    Write-Host "  [+] Starting $name..." -ForegroundColor Yellow',
    '    if ($args) {',
    '        $p = Start-Process -FilePath $cmd -ArgumentList $args -NoNewWindow -PassThru',
    '    } else {',
    '        $p = Start-Process -FilePath $cmd -NoNewWindow -PassThru',
    '    }',
    '    return $p',
    '}',
    '',
    'try {'
  ];

  for (const s of services) {
    ps1Lines.push(`    $processes += Start-DevService "${s.name}" "${s.cmd}" "${s.args || ''}"`);
  }

  ps1Lines.push(
    '',
    '    Write-Host "✅ All services running! Press Ctrl+C to stop all." -ForegroundColor Green',
    '    while ($true) { Start-Sleep -Seconds 1 }',
    '}',
    'finally {',
    '    Write-Host "`n🛑 Shutting down all services cleanly..." -ForegroundColor Red',
    '    foreach ($p in $processes) {',
    '        if ($p -and -not $p.HasExited) {',
    '            Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue',
    '        }',
    '    }',
    '    Write-Host "All processes terminated." -ForegroundColor DarkGray',
    '}'
  );

  const ps1Path = path.join(scriptsDir, 'dev.ps1');
  await fsp.writeFile(ps1Path, ps1Lines.join('\r\n'), 'utf-8');

  // 2. Generate scripts/dev.sh
  const shLines = [
    '#!/usr/bin/env bash',
    '# Generated by Workspace Tree Conductor Stack',
    'set -e',
    '',
    'echo -e "\\033[1;36m🚀 Starting Local Dev Stack for ' + path.basename(targetPath) + '...\\033[0m"',
    'PIDS=()',
    '',
    'cleanup() {',
    '    echo -e "\\n\\033[1;31m🛑 Shutting down all services cleanly...\\033[0m"',
    '    for pid in "${PIDS[@]}"; do',
    '        if kill -0 "$pid" 2>/dev/null; then',
    '            kill "$pid" 2>/dev/null || true',
    '        fi',
    '    done',
    '    wait 2>/dev/null',
    '    echo -e "\\033[0;90mAll processes terminated.\\033[0m"',
    '}',
    'trap cleanup SIGINT SIGTERM EXIT',
    ''
  ];

  for (const s of services) {
    const fullCmd = s.args ? `${s.cmd} ${s.args}` : s.cmd;
    shLines.push(`echo -e "\\033[1;33m  [+] Starting ${s.name}...\\033[0m"`);
    shLines.push(`${fullCmd} &`);
    shLines.push(`PIDS+=($!)`);
  }

  shLines.push(
    '',
    'echo -e "\\033[1;32m✅ All services running! Press Ctrl+C to stop all.\\033[0m"',
    'wait'
  );

  const shPath = path.join(scriptsDir, 'dev.sh');
  await fsp.writeFile(shPath, shLines.join('\n'), 'utf-8');

  return {
    success: true,
    message: 'Generated scripts/dev.ps1 and scripts/dev.sh',
    services,
    files: ['scripts/dev.ps1', 'scripts/dev.sh']
  };
}

async function generateDesignTokens(targetPath, options = {}) {
  const accent = options.accent || '#0284c7';
  const designFile = path.join(targetPath, 'DESIGN.md');

  const content = `# Design System & 60-30-10 Visual Spine

This design specification enforces visual calm and contrast hierarchy across all UI components.

---

## 1. 60-30-10 Color Architecture

| Ratio | Layer | Role | Dark Mode Value | Light Mode Value |
|---|---|---|---|---|
| **60%** | **Neutral Canvas** | Canvas background & page base | \`#09090b\` / \`#0f172a\` | \`#f8fafc\` / \`#f4f4f5\` |
| **30%** | **Structural Surface** | Cards, headers, modals, sidebars | \`#18181b\` / \`#1e293b\` | \`#ffffff\` / \`#f1f5f9\` |
| **10%** | **High-Contrast Accent** | CTAs, active badges, focus rings | \`${accent}\` | \`${accent}\` |

---

## 2. Typography Hierarchy

- **Display & Headings:** Plus Jakarta Sans, Geist, Space Grotesk
- **UI & Body:** Inter, Geist Text, System Sans-Serif
- **Code & Monospace:** JetBrains Mono, Fira Code

---

## 3. WCAG AAA Contrast Rule
All primary action buttons and badge indicators must maintain at least 4.5:1 text contrast and 3:1 graphical element contrast against both 60% and 30% background surfaces.
`;

  await fsp.writeFile(designFile, content, 'utf-8');
  return { success: true, file: 'DESIGN.md', path: designFile };
}

let activeAgentProcess = null;

function runConductorAgent(targetPath, prompt, engine = 'agy', env = 'windows') {
  if (activeAgentProcess) {
    try {
      activeAgentProcess.kill();
    } catch {}
    activeAgentProcess = null;
  }

  const isWsl = env === 'ubuntu' || isWslPath(targetPath);
  let cmd = '';
  let args = [];

  if (engine === 'agy') {
    if (isWsl) {
      cmd = 'wsl.exe';
      args = ['-d', 'Ubuntu', '--cd', toLinuxPath(targetPath), 'agy', prompt];
    } else {
      cmd = 'agy.exe';
      args = [prompt];
    }
  } else if (engine === 'claude') {
    if (isWsl) {
      cmd = 'wsl.exe';
      args = ['-d', 'Ubuntu', '--cd', toLinuxPath(targetPath), 'claude', '-p', prompt];
    } else {
      cmd = 'claude.cmd';
      args = ['-p', prompt];
    }
  } else if (engine === 'gemini') {
    if (isWsl) {
      cmd = 'wsl.exe';
      args = ['-d', 'Ubuntu', '--cd', toLinuxPath(targetPath), 'gemini', prompt];
    } else {
      cmd = 'powershell.exe';
      args = ['-NoProfile', '-Command', `gemini "${prompt.replace(/"/g, '\\"')}"`];
    }
  } else {
    // Shell execution
    if (isWsl) {
      cmd = 'wsl.exe';
      args = ['-d', 'Ubuntu', '--cd', toLinuxPath(targetPath), 'bash', '-c', prompt];
    } else {
      cmd = 'powershell.exe';
      args = ['-NoProfile', '-Command', prompt];
    }
  }

  const child = spawn(cmd, args, {
    cwd: isWsl ? undefined : targetPath,
    shell: !isWsl,
    windowsHide: true
  });

  activeAgentProcess = child;

  const broadcastAgent = (type, text) => {
    broadcastToClients({
      type: 'agent-stream',
      stream: type,
      text,
      engine,
      projectPath: targetPath,
      timestamp: new Date().toISOString()
    });
  };

  broadcastAgent('status', `\n🤖 [Conductor ${engine.toUpperCase()}] Running: ${prompt}\n📂 Working Dir: ${targetPath}\n\n`);

  child.stdout.on('data', chunk => broadcastAgent('stdout', chunk.toString()));
  child.stderr.on('data', chunk => broadcastAgent('stderr', chunk.toString()));
  child.on('error', err => broadcastAgent('error', `❌ Agent failed to start: ${err.message}\n`));
  child.on('close', code => {
    broadcastAgent('exit', `\n⏹️ [Agent Finished] Exit code ${code}\n`);
    activeAgentProcess = null;
  });

  return { success: true, message: `Agent running with ${engine}` };
}

async function getConductorSettings() {
  await ensureDataDir();
  const defaults = {
    defaultEngine: 'agy',
    reasoningBudget: 'large (xhigh)',
    defaultEnv: 'windows'
  };
  if (fs.existsSync(CONDUCTOR_SETTINGS_FILE)) {
    try {
      const data = JSON.parse(await fsp.readFile(CONDUCTOR_SETTINGS_FILE, 'utf-8'));
      return { ...defaults, ...data };
    } catch {}
  }
  return defaults;
}

async function saveConductorSettings(settings) {
  await ensureDataDir();
  const current = await getConductorSettings();
  const updated = { ...current, ...settings };
  await fsp.writeFile(CONDUCTOR_SETTINGS_FILE, JSON.stringify(updated, null, 2), 'utf-8');
  return { success: true, settings: updated };
}

// MIME types dictionary
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // --- API Routes ---
  if (pathname === '/api/roots') {
    const roots = await getRoots();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ roots }));
    return;
  }

  if (pathname === '/api/browse') {
    const targetPath = url.searchParams.get('path');
    const showHidden = url.searchParams.get('showHidden') || 'projects';
    const projectsOnly = url.searchParams.get('projectsOnly') !== 'false';
    if (!targetPath) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Path parameter is required' }));
      return;
    }
    const data = await browseDirectory(targetPath, 120, showHidden, projectsOnly);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
    return;
  }

  if (pathname === '/api/project-details') {
    const targetPath = url.searchParams.get('path');
    if (!targetPath) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Path parameter is required' }));
      return;
    }
    const data = await getProjectDetails(targetPath);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
    return;
  }

  if (pathname === '/api/network-info') {
    const ifaces = os.networkInterfaces();
    const lanIps = [];
    for (const name of Object.keys(ifaces)) {
      for (const iface of ifaces[name]) {
        if (iface.family === 'IPv4' && !iface.internal) {
          lanIps.push(iface.address);
        }
      }
    }
    const lanUrl = lanIps.length > 0 ? `http://${lanIps[0]}:${PORT}` : `http://localhost:${PORT}`;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      port: PORT,
      localUrl: `http://localhost:${PORT}`,
      lanUrl,
      lanIp: lanIps[0] || '127.0.0.1'
    }));
    return;
  }

  if (pathname === '/api/search') {
    const q = url.searchParams.get('q') || '';
    const showHidden = url.searchParams.get('showHidden') || 'projects';
    const projectsOnly = url.searchParams.get('projectsOnly') !== 'false';
    const results = await searchPaths(q, showHidden, projectsOnly);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ results }));
    return;
  }

  if (pathname === '/api/run-terminal' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const { path: targetPath, command, cwd, title } = JSON.parse(body || '{}');
        if (!targetPath && !cwd) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Path is required' }));
          return;
        }
        const result = await runTerminal(targetPath, command, cwd, title);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  if (pathname === '/api/launch' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const { action, path: targetPath, title } = JSON.parse(body || '{}');
        if (!action || !targetPath) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Action and path required' }));
          return;
        }
        const result = await launchAction(action, targetPath, title);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // File Content Viewer API
  if (pathname === '/api/file-content') {
    const targetPath = url.searchParams.get('path');
    if (!targetPath) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Path parameter is required' }));
      return;
    }
    const result = await getFileContent(targetPath);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

  // In-App Dev Server Controller APIs (Multi-Project Support)
  if (pathname === '/api/server-start' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const { path: targetPath, command, cwd, name } = JSON.parse(body || '{}');
        const result = startDevServerProcess(targetPath, command, cwd, name);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  if (pathname === '/api/server-stop' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const { path: targetPath, all } = JSON.parse(body || '{}');
        const result = stopDevServerProcess(all ? null : targetPath);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  if (pathname === '/api/service-shutdown' && req.method === 'POST') {
    stopDevServerProcess(null);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, message: 'Workspace Tree Service is shutting down.' }));
    setTimeout(() => {
      process.exit(0);
    }, 400);
    return;
  }

  if (pathname === '/api/server-status') {
    const qPath = url.searchParams.get('path');
    const servers = getActiveServersSummary();
    const isSpecificRunning = qPath ? activeServers.has(normalizePathKey(qPath)) : servers.length > 0;
    const specificInfo = qPath && activeServers.get(normalizePathKey(qPath)) ? activeServers.get(normalizePathKey(qPath)).info : (servers[0] || null);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      running: isSpecificRunning,
      count: servers.length,
      servers,
      info: specificInfo
    }));
    return;
  }

  // Server-Sent Events (SSE) Live Log Stream for In-App Console
  if (pathname === '/api/server-stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*'
    });
    // Send initial snapshot of all servers and recent logs
    const allLogs = [];
    for (const item of activeServers.values()) {
      allLogs.push(...item.logs);
    }
    allLogs.sort((a, b) => (a.timestamp > b.timestamp ? 1 : -1));

    res.write(`data: ${JSON.stringify({
      type: 'init',
      servers: getActiveServersSummary(),
      logs: allLogs
    })}\n\n`);
    sseClients.add(res);
    req.on('close', () => {
      sseClients.delete(res);
    });
    return;
  }

  // --- Workspace Tree Power Features APIs ---

  // 1. Dual-OS Path Translation
  if (pathname === '/api/translate-path') {
    const targetPath = url.searchParams.get('path');
    const result = translatePath(targetPath);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

  // 2. Git Status Inspection
  if (pathname === '/api/git-status') {
    const targetPath = url.searchParams.get('path');
    const result = await getGitStatus(targetPath);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

  // 3. Active Listening Dev Ports
  if (pathname === '/api/active-ports') {
    const targetPath = url.searchParams.get('path');
    const result = await getActiveListeningPorts(targetPath);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

  if (pathname === '/api/kill-port' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const { port, pid, os } = JSON.parse(body || '{}');
        const result = await killPortProcess(port, pid, os);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // 4. Storage Footprint & Cleaner
  if (pathname === '/api/storage-footprint') {
    const targetPath = url.searchParams.get('path');
    const result = await getStorageFootprint(targetPath);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

  if (pathname === '/api/clean-artifacts' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const { path: targetPath, targets } = JSON.parse(body || '{}');
        const result = await cleanArtifacts(targetPath, targets);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  
  if (pathname === '/api/open-cockpit') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, message: 'Browser mode' }));
    return;
  }

  // --- Conductor Stack & Pinned Projects APIs ---
  if (pathname === '/api/projects/pinned' && req.method === 'GET') {
    try {
      const projects = await getPinnedProjects();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, projects }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  if (pathname === '/api/projects/pin' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const { path: targetPath, name, tags } = JSON.parse(body || '{}');
        if (!targetPath) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Target path is required' }));
          return;
        }
        const result = await pinProject(targetPath, { name, tags });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  if (pathname === '/api/projects/unpin' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const { path: targetPath } = JSON.parse(body || '{}');
        if (!targetPath) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Target path is required' }));
          return;
        }
        const result = await unpinProject(targetPath);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  if (pathname === '/api/conductor/profile' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const { path: targetPath, forceRescan } = JSON.parse(body || '{}');
        if (!targetPath) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Path is required' }));
          return;
        }
        const result = await profileStack(targetPath, !!forceRescan);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  if (pathname === '/api/conductor/generate-runner' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const { path: targetPath, services } = JSON.parse(body || '{}');
        if (!targetPath) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Path is required' }));
          return;
        }
        const result = await generateDevRunner(targetPath, services);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  if (pathname === '/api/conductor/generate-tokens' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const { path: targetPath, theme, accent } = JSON.parse(body || '{}');
        if (!targetPath) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Path is required' }));
          return;
        }
        const result = await generateDesignTokens(targetPath, { theme, accent });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  if (pathname === '/api/conductor/agent-exec' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const { path: targetPath, prompt, engine, env } = JSON.parse(body || '{}');
        if (!targetPath || !prompt) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Path and prompt are required' }));
          return;
        }
        const result = runConductorAgent(targetPath, prompt, engine, env);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  if (pathname === '/api/conductor/settings') {
    if (req.method === 'GET') {
      try {
        const settings = await getConductorSettings();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, settings }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', async () => {
        try {
          const newSettings = JSON.parse(body || '{}');
          const result = await saveConductorSettings(newSettings);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: err.message }));
        }
      });
      return;
    }
  }

  // --- Static File Serving ---
  let filePath = path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname);
  
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Access Denied');
    return;
  }

  try {
    const stats = await fsp.stat(filePath);
    if (stats.isDirectory()) {
      filePath = path.join(filePath, 'index.html');
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const content = await fsp.readFile(filePath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0'
    });
    res.end(content);
  } catch (err) {
    try {
      const fallback = await fsp.readFile(path.join(PUBLIC_DIR, 'index.html'));
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0'
      });
      res.end(fallback);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
    }
  }
});

// Start Server with Auto-fallback
function startServer(portToTry) {
  server.listen(portToTry, '0.0.0.0', () => {
    const ifaces = os.networkInterfaces();
    let lanIp = '127.0.0.1';
    for (const name of Object.keys(ifaces)) {
      for (const iface of ifaces[name]) {
        if (iface.family === 'IPv4' && !iface.internal) {
          lanIp = iface.address;
          break;
        }
      }
    }

    console.log(`\n======================================================`);
    console.log(`  🌲 Dual-OS Workspace Tree running at:`);
    console.log(`  -> Local:   http://localhost:${portToTry}`);
    console.log(`  -> Network: http://${lanIp}:${portToTry} (Share with friends)`);
    console.log(`  -> Port:    ${portToTry}`);
    console.log(`======================================================\n`);
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.warn(`Port ${portToTry} is in use, trying port ${portToTry + 1}...`);
      startServer(portToTry + 1);
    } else {
      console.error('Server error:', err);
    }
  });
}

startServer(PORT);
