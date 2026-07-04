// Guard: If ELECTRON_RUN_AS_NODE is set, relaunch without it.
// This env var forces Electron into pure Node.js mode where
// require('electron') returns a string path instead of the API.
if (process.env.ELECTRON_RUN_AS_NODE) {
  const electronPath = require('electron'); // string path in this mode
  const env = Object.assign({}, process.env);
  delete env.ELECTRON_RUN_AS_NODE;
  const child = require('child_process').spawn(electronPath, ['.'], {
    cwd: __dirname,
    env: env,
    stdio: 'inherit'
  });
  child.on('close', (code) => process.exit(code || 0));
  child.on('error', (err) => {
    console.error('Failed to relaunch Electron:', err);
    process.exit(1);
  });
  return;
}

const { app, BrowserWindow, ipcMain, dialog, Menu, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

/* ===== Logger ===== */
// Force-enable ANSI colors (Electron main process stdout is not a TTY,
// so chalk auto-detects and disables colors). Level 3 = truecolor.
const chalk = require('chalk');
chalk.level = 3;

const TAG = chalk.hex('#7c6aef').bold('[Agent Hub]');
const log = {
  info:    (msg) => console.log(`${TAG} ${chalk.cyan('[i]')} ${msg}`),
  success: (msg) => console.log(`${TAG} ${chalk.green('[+]')} ${msg}`),
  warn:    (msg) => console.log(`${TAG} ${chalk.yellow('[!]')} ${msg}`),
  error:   (msg) => console.log(`${TAG} ${chalk.red('[x]')} ${msg}`),
};

/* ===== Stdout/Stderr noise filter ===== */
// Suppress Chromium, libpng, Sogou IME, and other non-actionable noise
// from polluting the console. Only Agent Hub's own log lines pass through.
const NOISE_PATTERNS = [
  /libpng warning/i,
  /iCCP: known incorrect sRGB profile/i,
  /data_router_sender/i,
  /t_skinfilemap/i,
  /kernel_switch/i,
  /SGRenderLog/i,
  /sogouime/i,
  /pingback_receiver/i,
  /GetProductDataInfo/i,
  /RegisterReceiver not supported/i,
  /\[ERROR:conduction\]/i,
  /\[ERROR:gpu/,
  /D3D11 create device failed/i,
  /gl\.sl/i,
  /Shader compilation/i,
  /Vulkan/i,
  /Fallback to Vulkan/i,
];

function shouldFilter(line) {
  const trimmed = line.trim();
  if (!trimmed) return false;  // keep empty lines (preserves newlines)
  // Filter bare numbers (e.g. "200" from HTTP status logging)
  if (/^\d{1,4}$/.test(trimmed)) return true;
  // Filter hex address prefixes from Chromium (e.g. "[6636:6612:0703/...")
  if (/^\[\d+:\d+:\d+\/\d+/.test(trimmed)) return true;
  return NOISE_PATTERNS.some(re => re.test(line));
}

const origStdoutWrite = process.stdout.write.bind(process.stdout);
const origStderrWrite = process.stderr.write.bind(process.stderr);

process.stdout.write = function(chunk, encoding, callback) {
  const text = chunk.toString();
  const lines = text.split('\n');
  const filtered = lines.filter(line => !shouldFilter(line));
  if (filtered.length === 0) return;
  origStdoutWrite(filtered.join('\n'), encoding, callback);
};

process.stderr.write = function(chunk, encoding, callback) {
  const text = chunk.toString();
  const lines = text.split('\n');
  const filtered = lines.filter(line => !shouldFilter(line));
  if (filtered.length === 0) return;
  origStderrWrite(filtered.join('\n'), encoding, callback);
};

let pty = null;
try {
  pty = require('node-pty');
} catch (e) {
  log.warn('node-pty unavailable, falling back to child_process mode');
}

let mainWindow;
const agentProcesses = {};

const DATA_DIR = path.join(__dirname, '.data');
const AGENTS_FILE = path.join(DATA_DIR, 'agents.json');

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function loadAgents() {
  ensureDataDir();
  if (fs.existsSync(AGENTS_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(AGENTS_FILE, 'utf-8'));
    } catch (e) {
      return [];
    }
  }
  return [];
}

function saveAgents(agents) {
  ensureDataDir();
  fs.writeFileSync(AGENTS_FILE, JSON.stringify(agents, null, 2));
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'Agent Hub',
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      enableRemoteModule: true
    },
    frame: true,
    titleBarStyle: 'default',
    autoHideMenuBar: true
  });

  mainWindow.loadFile('index.html');

  // Remove native menu bar; custom HTML menu bar handles all actions
  Menu.setApplicationMenu(null);

  mainWindow.on('closed', () => {
    Object.values(agentProcesses).forEach(item => {
      if (item.disposables) {
        item.disposables.forEach(d => { try { d.dispose(); } catch(e) {} });
      }
      try {
        item.proc.kill();
      } catch (e) {}
    });
    mainWindow = null;
  });
}

ipcMain.on('get-agents', (event) => {
  event.reply('agents-loaded', loadAgents());
});

ipcMain.on('save-agent', (event, agent) => {
  const agents = loadAgents();
  agents.push(agent);
  saveAgents(agents);
  event.reply('agent-saved', agents);
});

ipcMain.on('delete-agent', (event, agentId) => {
  const agents = loadAgents().filter(a => a.id !== agentId);
  saveAgents(agents);
  event.reply('agent-deleted', agents);
});

ipcMain.on('update-agent', (event, agent) => {
  const agents = loadAgents().map(a => a.id === agent.id ? agent : a);
  saveAgents(agents);
  event.reply('agent-updated', agents);
});

ipcMain.on('select-directory', (event) => {
  dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
    title: 'Select Project Directory'
  }).then(result => {
    if (!result.canceled && result.filePaths.length > 0) {
      event.reply('directory-selected', result.filePaths[0]);
    }
  }).catch(err => {
    log.error(`Directory dialog error: ${err.message}`);
  });
});

ipcMain.on('launch-agent', (event, { agentId, toolType, directory, customCommand, cols, rows }) => {
  // Clean up stale process if exists
  if (agentProcesses[agentId]) {
    if (agentProcesses[agentId].disposables) {
      agentProcesses[agentId].disposables.forEach(d => { try { d.dispose(); } catch(e) {} });
    }
    try { agentProcesses[agentId].proc.kill(); } catch(e) {}
    delete agentProcesses[agentId];
  }

  log.info(`Starting ${toolType} agent in ${chalk.gray(directory)}`);

  let command;
  let args = [];

  switch (toolType) {
    case 'opencode':
      command = 'opencode';
      break;
    case 'claude':
      command = 'claude';
      args = ['code'];
      break;
    case 'custom':
      const cmdParts = customCommand.split(' ');
      command = cmdParts[0];
      args = cmdParts.slice(1);
      break;
    default:
      event.reply('agent-status', {
        agentId,
        status: 'error',
        message: 'Unknown tool type'
      });
      return;
  }

  let proc;
  let isPTY = false;
  
  if (pty) {
    try {
      let ptyCommand = command;
      let ptyArgs = args;
      if (process.platform === 'win32') {
        ptyCommand = 'cmd.exe';
        ptyArgs = ['/c', command, ...args];
      }

      proc = pty.spawn(ptyCommand, ptyArgs, {
        cwd: directory,
        env: {
          ...process.env,
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor'
        },
        name: 'xterm-256color',
        cols: cols || 80,
        rows: rows || 24,
        useConpty: true
      });
      isPTY = true;
      log.success(`Terminal ready ${chalk.gray(`(PID ${proc.pid})`)}`);
    } catch (err) {
      log.error(`PTY spawn failed: ${err.message}`);
    }
  }
  
  if (!proc) {
    try {
      proc = spawn(command, args, {
        cwd: directory,
        shell: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
          HOME: process.env.HOME || process.env.USERPROFILE
        }
      });
      log.warn(`Fallback to child_process ${chalk.gray(`(PID ${proc.pid})`)}`);
    } catch (err) {
      log.error(`Process spawn failed: ${err.message}`);
      event.reply('agent-status', {
        agentId,
        status: 'error',
        message: err.message
      });
      return;
    }
  }

  let dataDisposable = null;
  let exitDisposable = null;

  agentProcesses[agentId] = {
    proc,
    isPTY,
    status: 'starting',
    command,
    args,
    directory,
    startTime: Date.now(),
    disposables: []
  };

  event.reply('agent-status', {
    agentId,
    status: 'starting'
  });

  const handleOutput = (data) => {
    const output = data.toString();
    if (agentProcesses[agentId]) {
      if (agentProcesses[agentId].status === 'starting') {
        agentProcesses[agentId].status = 'running';
        event.reply('agent-status', {
          agentId,
          status: 'running'
        });
      }
      event.reply('terminal-data', {
        agentId,
        data: output
      });
    }
  };

  if (isPTY) {
    dataDisposable = proc.onData(handleOutput);
  } else {
    proc.stdout.on('data', handleOutput);
    proc.stderr.on('data', handleOutput);
  }

  const handleError = (err) => {
    log.error(`Process error: ${err.message}`);
    if (agentProcesses[agentId]) {
      if (agentProcesses[agentId].disposables) {
        agentProcesses[agentId].disposables.forEach(d => { try { d.dispose(); } catch(e) {} });
      }
      event.reply('agent-status', {
        agentId,
        status: 'error',
        message: err.message
      });
      delete agentProcesses[agentId];
    }
  };

  if (isPTY) {
    // node-pty v1.x has no onError event; spawn errors are caught by try/catch above
  } else {
    proc.on('error', handleError);
  }

  const handleExit = (code, signal) => {
    if (agentProcesses[agentId]) {
      if (agentProcesses[agentId].disposables) {
        agentProcesses[agentId].disposables.forEach(d => { try { d.dispose(); } catch(e) {} });
      }
      const status = signal ? 'stopped' : 'exited';
      log.info(`Agent ${status}${code != null ? chalk.gray(` (exit code ${code})`) : ''}`);
      event.reply('agent-status', {
        agentId,
        status,
        code,
        signal
      });
      delete agentProcesses[agentId];
    }
  };

  if (isPTY) {
    exitDisposable = proc.onExit(({ code, signal }) => handleExit(code, signal));
  } else {
    proc.on('exit', handleExit);
  }

  // Store disposables for proper cleanup on stop/exit
  agentProcesses[agentId].disposables = [dataDisposable, exitDisposable].filter(Boolean);

  // No fallback timers - PTY output is streamed directly to the terminal.
  // Injecting text into a running TUI app corrupts its screen layout.
});

ipcMain.on('terminal-input', (event, { agentId, input }) => {
  if (agentProcesses[agentId]) {
    try {
      const proc = agentProcesses[agentId].proc;
      if (agentProcesses[agentId].isPTY) {
        proc.write(input);
      } else {
        proc.stdin.write(input);
      }
    } catch (e) {
      // input write failure is non-fatal
    }
  }
});

ipcMain.on('stop-agent', (event, agentId) => {
  const item = agentProcesses[agentId];
  if (!item) return;

  log.info(`Stopping agent ${chalk.gray(`(PID ${item.proc.pid})`)}`);

  if (item.disposables) {
    item.disposables.forEach(d => { try { d.dispose(); } catch(e) {} });
  }

  delete agentProcesses[agentId];

  try {
    event.reply('agent-status', { agentId, status: 'stopped' });
  } catch (e) {}

  try {
    if (item.isPTY) {
      try { item.proc.kill(); } catch (e) {}
      if (process.platform === 'win32') {
        require('child_process').exec(
          `taskkill /F /T /PID ${item.proc.pid}`,
          () => {}
        );
      }
    } else {
      try { item.proc.kill('SIGKILL'); } catch (e) {}
    }
  } catch (e) {
    // kill error is non-fatal
  }
});

ipcMain.on('check-running', (event, agentId) => {
  event.reply('running-status', {
    agentId,
    isRunning: !!agentProcesses[agentId]
  });
});

ipcMain.on('resize-terminal', (event, { agentId, cols, rows }) => {
  if (agentProcesses[agentId] && agentProcesses[agentId].isPTY) {
    try {
      agentProcesses[agentId].proc.resize(cols, rows);
    } catch (e) {
      // resize failure is non-fatal
    }
  }
});

// Custom menu bar actions
ipcMain.on('menu-action', (event, action) => {
  switch (action) {
    case 'add-agent':
      mainWindow.webContents.send('add-agent');
      break;
    case 'reload':
      mainWindow.webContents.reload();
      break;
    case 'devtools':
      mainWindow.webContents.toggleDevTools();
      break;
    case 'quit':
      app.quit();
      break;
  }
});

process.on('uncaughtException', (err) => {
  log.error(`Uncaught exception: ${err.message}`);
});

process.on('unhandledRejection', (reason) => {
  log.error(`Unhandled rejection: ${reason}`);
});

app.whenReady().then(() => {
  createWindow();
  log.success('Agent Hub is ready');
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (mainWindow === null) {
    createWindow();
  }
});