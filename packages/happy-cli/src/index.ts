#!/usr/bin/env node

/**
 * CLI entry point for happy command
 * 
 * Simple argument parsing without any CLI framework dependencies
 */


import chalk from 'chalk'
import { isDebug } from '@/utils/env'
import { logger } from './ui/logger'
import packageJson from '../package.json'
import type { StartOptions } from '@/claude/runClaude'
import { execFileSync } from 'node:child_process'
import { PUBLIC_DAEMON_SUBCOMMANDS, resolveCliInvocation, suggestClosestCommand } from './cli/commandRouting'

// Give the process a distinctive title so it does not show up as a generic
// `node ... dist/index.mjs ...` in `ps`/`pkill`. Otherwise tooling and AI agents that
// run `pkill -f index.mjs` to kill some unrelated `index.mjs` service also kill Happy
// (notably the long-lived daemon) by accident. On Linux, assigning `process.title`
// overwrites the argv shown in `/proc/<pid>/cmdline`, so `index.mjs` no longer appears.
// We keep the `happy-next-cli` token (matched by daemon process discovery in
// `daemon/doctor.ts`, and as the truncated `comm` matched by `name.includes('happy')`)
// and the original args (used to classify daemon / session / version-check processes).
process.title = ['happy-next-cli', ...process.argv.slice(2)].join(' ');

(async () => {
  const rawArgs = process.argv.slice(2)
  const invocation = resolveCliInvocation(rawArgs)

  if (invocation.kind === 'help') {
    printTopLevelHelp()
    process.exit(0)
  }

  if (invocation.kind === 'version') {
    await printVersions()
    process.exit(0)
  }

  if (invocation.kind === 'unknown-option') {
    console.error(chalk.red(`Error: unknown option "${invocation.option}"`))
    console.error(`\nTo run Claude with these arguments, use:\n  ${chalk.cyan(['happy', 'claude', ...rawArgs].join(' '))}`)
    console.error(`\nRun ${chalk.cyan('happy --help')} to see all available commands.`)
    process.exit(2)
  }

  if (invocation.kind === 'unknown-command') {
    console.error(chalk.red(`Error: unknown command "${invocation.command}"`))
    if (invocation.suggestion) {
      console.error(`\nDid you mean?\n  ${chalk.cyan(['happy', invocation.suggestion, ...rawArgs.slice(1)].join(' '))}`)
    }
    console.error(`\nTo pass these arguments to Claude, use:\n  ${chalk.cyan(['happy', 'claude', ...rawArgs].join(' '))}`)
    console.error(`\nRun ${chalk.cyan('happy --help')} to see all available commands.`)
    process.exit(2)
  }

  const args = invocation.kind === 'claude' ? invocation.args : rawArgs

  // If --version is passed - do not log, its likely daemon inquiring about our version
  if (!args.includes('--version')) {
    logger.debug('Starting happy CLI with args: ', process.argv)
  }

  // Check if first argument is a subcommand
  const subcommand = invocation.kind === 'happy-command' ? invocation.command : undefined
  
  // Log which subcommand was detected (for debugging)
  if (!args.includes('--version')) {
  }

  if (
    subcommand === 'status'
    || subcommand === 'context'
    || subcommand === 'exec'
    || subcommand === 'transfer'
    || subcommand === 'run'
    || subcommand === 'session'
    || subcommand === 'subsession'
    || subcommand === 'schedule'
  ) {
    const { handlePlatformCommand } = await import('@/cli/platformCommands');
    const exitCode = await handlePlatformCommand(subcommand, args.slice(1));
    process.exit(exitCode);
  } else if (subcommand === 'emulator') {
    try {
      const { handleEmulatorCommand } = await import('@/commands/emulator');
      const exitCode = await handleEmulatorCommand(args.slice(1));
      process.exit(exitCode);
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (isDebug()) {
        console.error(error)
      }
      process.exit(1)
    }
  } else if (subcommand === 'computer') {
    try {
      const { handleComputerCommand } = await import('@/commands/computer');
      const exitCode = await handleComputerCommand(args.slice(1));
      process.exit(exitCode);
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (isDebug()) {
        console.error(error)
      }
      process.exit(1)
    }
  } else if (subcommand === 'doctor') {
    // Check for clean subcommand
    if (args[1] === 'clean') {
      const { killRunawayHappyProcesses } = await import('./daemon/doctor')
      const result = await killRunawayHappyProcesses()
      console.log(`Cleaned up ${result.killed} runaway processes`)
      if (result.errors.length > 0) {
        console.log('Errors:', result.errors)
      }
      process.exit(0)
    }
    const { runDoctorCommand } = await import('./ui/doctor')
    await runDoctorCommand();
    return;
  } else if (subcommand === 'auth') {
    // Handle auth subcommands
    try {
      const { handleAuthCommand } = await import('./commands/auth')
      await handleAuthCommand(args.slice(1));
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (isDebug()) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'login') {
    try {
      const { handleAuthCommand } = await import('./commands/auth')
      await handleAuthCommand(['login', ...args.slice(1)]);
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (isDebug()) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'codex') {
    // Handle codex command
    const {
      CODEX_CLI_HELP,
      CodexCliSelectionCancelledError,
      CodexCliUsageError,
      parseCodexCliInvocation,
      resolveCodexResumeFile,
    } = await import('./codex/cli');
    try {
      const [
        { runCodex },
        { resolveCodexResumeDirectory },
        { authAndSetupMachineIfNeeded },
        { isDaemonRunningCurrentlyInstalledHappyVersion, startDaemonDetached },
      ] = await Promise.all([
        import('@/codex/runCodex'),
        import('./codex/resumeDirectory'),
        import('./ui/auth'),
        import('./daemon/controlClient'),
      ]);

      const codexInvocation = parseCodexCliInvocation(args.slice(1));
      if (codexInvocation.kind === 'help') {
        console.log(CODEX_CLI_HELP);
        return;
      }

      const resumeFile = codexInvocation.kind === 'resume'
        ? await resolveCodexResumeFile(codexInvocation)
        : undefined;
      
      if (resumeFile && codexInvocation.kind === 'resume') {
        const directory = await resolveCodexResumeDirectory(resumeFile, process.cwd(), codexInvocation.resumeCwd);
        // Select cwd before creating Happy metadata or starting the Codex backend.
        process.chdir(directory);
      }

      const {
        credentials
      } = await authAndSetupMachineIfNeeded();

      // Auto-start daemon for codex (same as claude/gemini)
      logger.debug('Ensuring Happy background service is running & matches our version...');
      if (!(await isDaemonRunningCurrentlyInstalledHappyVersion())) {
        logger.debug('Starting Happy background service...');
        startDaemonDetached();
        // Give daemon a moment to write PID & port file
        await new Promise(resolve => setTimeout(resolve, 200));
      }

      await runCodex({ credentials, startedBy: codexInvocation.startedBy, resumeFile });
      // Do not force exit here; allow instrumentation to show lingering handles
    } catch (error) {
      if (error instanceof CodexCliSelectionCancelledError) {
        return;
      }
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (error instanceof CodexCliUsageError) {
        console.error(`Run ${chalk.cyan('happy codex --help')} for usage.`)
      }
      if (isDebug()) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'gemini') {
    // Handle gemini subcommands
    const geminiSubcommand = args[1];
    
    // Handle "happy gemini model set <model>" command
    if (geminiSubcommand === 'model' && args[2] === 'set' && args[3]) {
      const modelName = args[3];
      const validModels = ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];
      
      if (!validModels.includes(modelName)) {
        console.error(`Invalid model: ${modelName}`);
        console.error(`Available models: ${validModels.join(', ')}`);
        process.exit(1);
      }
      
      try {
        const { existsSync, readFileSync, writeFileSync, mkdirSync } = require('fs');
        const { join } = require('path');
        const { homedir } = require('os');
        
        const configDir = join(homedir(), '.gemini');
        const configPath = join(configDir, 'config.json');
        
        // Create directory if it doesn't exist
        if (!existsSync(configDir)) {
          mkdirSync(configDir, { recursive: true });
        }
        
        // Read existing config or create new one
        let config: any = {};
        if (existsSync(configPath)) {
          try {
            config = JSON.parse(readFileSync(configPath, 'utf-8'));
          } catch (error) {
            // Ignore parse errors, start fresh
            config = {};
          }
        }
        
        // Update model in config
        config.model = modelName;
        
        // Write config back
        writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8');
        console.log(`✓ Model set to: ${modelName}`);
        console.log(`  Config saved to: ${configPath}`);
        console.log(`  This model will be used in future sessions.`);
        process.exit(0);
      } catch (error) {
        console.error('Failed to save model configuration:', error);
        process.exit(1);
      }
    }
    
    // Handle "happy gemini model get" command
    if (geminiSubcommand === 'model' && args[2] === 'get') {
      try {
        const { existsSync, readFileSync } = require('fs');
        const { join } = require('path');
        const { homedir } = require('os');
        
        const configPaths = [
          join(homedir(), '.gemini', 'config.json'),
          join(homedir(), '.config', 'gemini', 'config.json'),
        ];
        
        let model: string | null = null;
        for (const configPath of configPaths) {
          if (existsSync(configPath)) {
            try {
              const config = JSON.parse(readFileSync(configPath, 'utf-8'));
              model = config.model || config.GEMINI_MODEL || null;
              if (model) break;
            } catch (error) {
              // Ignore parse errors
            }
          }
        }
        
        if (model) {
          console.log(`Current model: ${model}`);
        } else if (process.env.GEMINI_MODEL) {
          console.log(`Current model: ${process.env.GEMINI_MODEL} (from GEMINI_MODEL env var)`);
        } else {
          console.log('Current model: gemini-2.5-pro (default)');
        }
        process.exit(0);
      } catch (error) {
        console.error('Failed to read model configuration:', error);
        process.exit(1);
      }
    }
    
    // Handle "happy gemini project set <project-id>" command
    if (geminiSubcommand === 'project' && args[2] === 'set' && args[3]) {
      const projectId = args[3];
      
      try {
        const { saveGoogleCloudProjectToConfig } = await import('@/gemini/utils/config');
        
        saveGoogleCloudProjectToConfig(projectId);
        console.log(`✓ Google Cloud Project set to: ${projectId}`);
        console.log(`  This project will be used for Google Workspace accounts.`);
        process.exit(0);
      } catch (error) {
        console.error('Failed to save project configuration:', error);
        process.exit(1);
      }
    }
    
    // Handle "happy gemini project get" command
    if (geminiSubcommand === 'project' && args[2] === 'get') {
      try {
        const { readGeminiLocalConfig } = await import('@/gemini/utils/config');
        const config = readGeminiLocalConfig();
        
        if (config.googleCloudProject) {
          console.log(`Current Google Cloud Project: ${config.googleCloudProject}`);
          if (config.googleCloudProjectEmail) {
            console.log(`  Linked to account: ${config.googleCloudProjectEmail}`);
          } else {
            console.log(`  Applies to: all accounts (global)`);
          }
        } else if (process.env.GOOGLE_CLOUD_PROJECT) {
          console.log(`Current Google Cloud Project: ${process.env.GOOGLE_CLOUD_PROJECT} (from env var)`);
        } else {
          console.log('No Google Cloud Project configured.');
          console.log('');
          console.log('If you see "Authentication required" error, you may need to set a project:');
          console.log('  happy gemini project set <your-project-id>');
          console.log('');
          console.log('This is required for Google Workspace accounts.');
          console.log('Guide: https://goo.gle/gemini-cli-auth-docs#workspace-gca');
        }
        process.exit(0);
      } catch (error) {
        console.error('Failed to read project configuration:', error);
        process.exit(1);
      }
    }
    
    // Handle "happy gemini project" (no subcommand) - show help
    if (geminiSubcommand === 'project' && !args[2]) {
      console.log('Usage: happy gemini project <command>');
      console.log('');
      console.log('Commands:');
      console.log('  set <project-id>   Set Google Cloud Project ID');
      console.log('  get                Show current Google Cloud Project ID');
      console.log('');
      console.log('Google Workspace accounts require a Google Cloud Project.');
      console.log('If you see "Authentication required" error, set your project ID.');
      console.log('');
      console.log('Guide: https://goo.gle/gemini-cli-auth-docs#workspace-gca');
      process.exit(0);
    }
    
    // Handle gemini command (ACP-based agent)
    try {
      const [
        { runGemini },
        { authAndSetupMachineIfNeeded },
        { isDaemonRunningCurrentlyInstalledHappyVersion, startDaemonDetached },
      ] = await Promise.all([
        import('@/gemini/runGemini'),
        import('./ui/auth'),
        import('./daemon/controlClient'),
      ]);
      
      // Parse startedBy argument
      let startedBy: 'daemon' | 'terminal' | undefined = undefined;
      for (let i = 1; i < args.length; i++) {
        if (args[i] === '--started-by') {
          startedBy = args[++i] as 'daemon' | 'terminal';
        }
      }
      
      const {
        credentials
      } = await authAndSetupMachineIfNeeded();

      // Auto-start daemon for gemini (same as claude)
      logger.debug('Ensuring Happy background service is running & matches our version...');
      if (!(await isDaemonRunningCurrentlyInstalledHappyVersion())) {
        logger.debug('Starting Happy background service...');
        startDaemonDetached();
        // Give daemon a moment to write PID & port file
        await new Promise(resolve => setTimeout(resolve, 200));
      }

      await runGemini({credentials, startedBy});
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (isDebug()) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'qoder' || subcommand === 'qodercn') {
    // Handle qoder / qodercn command (Qoder CLI over ACP)
    try {
      const [
        { runQoder },
        { authAndSetupMachineIfNeeded },
        { isDaemonRunningCurrentlyInstalledHappyVersion, startDaemonDetached },
      ] = await Promise.all([
        import('@/qoder/runQoder'),
        import('./ui/auth'),
        import('./daemon/controlClient'),
      ]);

      const startedByIndex = args.indexOf('--started-by');
      const startedBy = startedByIndex > 0 ? args[startedByIndex + 1] as 'daemon' | 'terminal' : undefined;
      const qoderBuild = subcommand === 'qodercn' ? 'cn' : undefined;

      const { credentials } = await authAndSetupMachineIfNeeded();

      logger.debug('Ensuring Happy background service is running & matches our version...');
      if (!(await isDaemonRunningCurrentlyInstalledHappyVersion())) {
        logger.debug('Starting Happy background service...');
        startDaemonDetached();
        await new Promise(resolve => setTimeout(resolve, 200));
      }

      await runQoder({ credentials, startedBy, qoderBuild });
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (isDebug()) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'antigravity') {
    // Handle antigravity command (Antigravity CLI over ACP)
    try {
      const [
        { runAntigravity },
        { authAndSetupMachineIfNeeded },
        { isDaemonRunningCurrentlyInstalledHappyVersion, startDaemonDetached },
      ] = await Promise.all([
        import('@/antigravity/runAntigravity'),
        import('./ui/auth'),
        import('./daemon/controlClient'),
      ]);

      const startedByIndex = args.indexOf('--started-by');
      const startedBy = startedByIndex > 0 ? args[startedByIndex + 1] as 'daemon' | 'terminal' : undefined;

      const { credentials } = await authAndSetupMachineIfNeeded();

      logger.debug('Ensuring Happy background service is running & matches our version...');
      if (!(await isDaemonRunningCurrentlyInstalledHappyVersion())) {
        logger.debug('Starting Happy background service...');
        startDaemonDetached();
        await new Promise(resolve => setTimeout(resolve, 200));
      }

      await runAntigravity({ credentials, startedBy });
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (isDebug()) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'deepseek') {
    // Handle deepseek command (DeepSeek Harness CLI over ACP)
    try {
      const [
        { runDeepSeek },
        { authAndSetupMachineIfNeeded },
        { isDaemonRunningCurrentlyInstalledHappyVersion, startDaemonDetached },
      ] = await Promise.all([
        import('@/deepseek/runDeepSeek'),
        import('./ui/auth'),
        import('./daemon/controlClient'),
      ]);

      const startedByIndex = args.indexOf('--started-by');
      const startedBy = startedByIndex > 0 ? args[startedByIndex + 1] as 'daemon' | 'terminal' : undefined;

      const { credentials } = await authAndSetupMachineIfNeeded();

      logger.debug('Ensuring Happy background service is running & matches our version...');
      if (!(await isDaemonRunningCurrentlyInstalledHappyVersion())) {
        logger.debug('Starting Happy background service...');
        startDaemonDetached();
        await new Promise(resolve => setTimeout(resolve, 200));
      }

      await runDeepSeek({ credentials, startedBy });
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (isDebug()) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'update') {
    try {
      const { handleUpdateCommand } = await import('./commands/update');
      await handleUpdateCommand();
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (isDebug()) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'logout') {
    try {
      const { handleAuthCommand } = await import('./commands/auth');
      await handleAuthCommand(['logout', ...args.slice(1)]);
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (isDebug()) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'notify') {
    // Handle notification command
    try {
      await handleNotifyCommand(args.slice(1));
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (isDebug()) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'daemon') {
    // Show daemon management help
    const daemonSubcommand = args[1]

    if (daemonSubcommand === 'list') {
      try {
        const { listDaemonSessions } = await import('./daemon/controlClient')
        const sessions = await listDaemonSessions()

        if (sessions.length === 0) {
          console.log('No active sessions this daemon is aware of (they might have been started by a previous version of the daemon)')
        } else {
          console.log('Active sessions:')
          console.log(JSON.stringify(sessions, null, 2))
        }
      } catch (error) {
        console.log('No daemon running')
      }
      return

    } else if (daemonSubcommand === 'stop-session') {
      const sessionId = args[2]
      if (!sessionId) {
        console.error('Session ID required')
        process.exit(1)
      }

      try {
        const { stopDaemonSession } = await import('./daemon/controlClient')
        const success = await stopDaemonSession(sessionId)
        console.log(success ? 'Session stopped' : 'Failed to stop session')
      } catch (error) {
        console.log('No daemon running')
      }
      return

    } else if (daemonSubcommand === 'start') {
      const { startDaemonDetachedAndAwaitReady } = await import('./daemon/controlClient')
      const started = await startDaemonDetachedAndAwaitReady(packageJson.version);
      console.log(started ? 'Daemon started successfully' : 'Failed to start daemon');
      process.exit(started ? 0 : 1);
    } else if (daemonSubcommand === 'start-sync') {
      const { startDaemon } = await import('./daemon/run')
      await startDaemon()
      process.exit(0)
    } else if (daemonSubcommand === 'stop') {
      const { stopDaemon } = await import('./daemon/controlClient')
      await stopDaemon()
      process.exit(0)
    } else if (daemonSubcommand === 'restart') {
      const { stopDaemon, startDaemonDetachedAndAwaitReady } = await import('./daemon/controlClient')
      await stopDaemon()
      const started = await startDaemonDetachedAndAwaitReady(packageJson.version);
      console.log(started ? 'Daemon restarted successfully' : 'Failed to restart daemon');
      process.exit(started ? 0 : 1)
    } else if (daemonSubcommand === 'status') {
      // Show daemon-specific doctor output
      const { runDoctorCommand } = await import('./ui/doctor')
      await runDoctorCommand('daemon')
      process.exit(0)
    } else if (daemonSubcommand === 'logs') {
      // Simply print the path to the latest daemon log file
      const { getLatestDaemonLog } = await import('./ui/logger')
      const latest = await getLatestDaemonLog()
      if (!latest) {
        console.log('No daemon logs found')
      } else {
        console.log(latest.path)
      }
      process.exit(0)
    } else if (daemonSubcommand === 'enable' || daemonSubcommand === 'install') {
      try {
        const { install } = await import('./daemon/install')
        await install()
      } catch (error) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
        process.exit(1)
      }
      process.exit(0)
    } else if (daemonSubcommand === 'disable' || daemonSubcommand === 'uninstall') {
      try {
        const { uninstall } = await import('./daemon/uninstall')
        await uninstall()
      } catch (error) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
        process.exit(1)
      }
      process.exit(0)
    } else if (!daemonSubcommand || daemonSubcommand === 'help' || daemonSubcommand === '--help' || daemonSubcommand === '-h') {
      console.log(`
${chalk.bold('happy daemon')} - Daemon management

${chalk.bold('Usage:')}
  happy daemon start              Start the daemon (detached)
  happy daemon stop               Stop the daemon (sessions stay alive)
  happy daemon restart            Restart the daemon
  happy daemon status             Show daemon status
  happy daemon list               List active sessions
  happy daemon enable             Enable auto-start on boot
  happy daemon disable            Disable auto-start on boot

  If you want to kill all happy related processes run
  ${chalk.cyan('happy doctor clean')}

${chalk.bold('Note:')} The daemon runs in the background and manages AI coding agent sessions.

${chalk.bold('To clean up runaway processes:')} Use ${chalk.cyan('happy doctor clean')}
`)
    } else {
      const suggestion = suggestClosestCommand(daemonSubcommand, PUBLIC_DAEMON_SUBCOMMANDS)
      console.error(chalk.red(`Error: unknown daemon command "${daemonSubcommand}"`))
      if (suggestion) {
        console.error(`\nDid you mean?\n  ${chalk.cyan(`happy daemon ${suggestion}`)}`)
      }
      process.exit(2)
    }
    return;
  } else {
    // Parse command line arguments for main command
    const options: StartOptions = {}
    let showHelp = false
    let showVersion = false
    let chromeOverride: boolean | undefined = undefined  // Track explicit --chrome or --no-chrome
    const unknownArgs: string[] = [] // Collect unknown args to pass through to claude
    const passthrough = invocation.kind === 'claude' && invocation.passthrough
    const argsToParse = passthrough ? [] : args

    if (passthrough) {
      options.claudeArgs = [...args]
    }

    for (let i = 0; i < argsToParse.length; i++) {
      const arg = argsToParse[i]

      if (arg === '-h' || arg === '--help') {
        showHelp = true
        // Also pass through to claude
        unknownArgs.push(arg)
      } else if (arg === '-v' || arg === '--version') {
        showVersion = true
        // Also pass through to claude (will show after our version)
        unknownArgs.push(arg)
      } else if (arg === '--happy-starting-mode') {
        const mode = argsToParse[++i]
        if (mode !== 'local' && mode !== 'remote') {
          console.error(chalk.red(`Invalid --happy-starting-mode value: ${mode}. Must be 'local' or 'remote'`))
          process.exit(1)
        }
        options.startingMode = mode
      } else if (arg === '--yolo') {
        // Shortcut for --dangerously-skip-permissions
        unknownArgs.push('--dangerously-skip-permissions')
      } else if (arg === '--started-by') {
        options.startedBy = argsToParse[++i] as 'daemon' | 'terminal'
      } else if (arg === '--js-runtime') {
        const runtime = argsToParse[++i]
        if (runtime !== 'node' && runtime !== 'bun') {
          console.error(chalk.red(`Invalid --js-runtime value: ${runtime}. Must be 'node' or 'bun'`))
          process.exit(1)
        }
        options.jsRuntime = runtime
      } else if (arg === '--claude-env') {
        // Parse KEY=VALUE environment variable to pass to Claude
        const envArg = argsToParse[++i]
        if (envArg && envArg.includes('=')) {
          const eqIndex = envArg.indexOf('=')
          const key = envArg.substring(0, eqIndex)
          const value = envArg.substring(eqIndex + 1)
          options.claudeEnvVars = options.claudeEnvVars || {}
          options.claudeEnvVars[key] = value
        } else {
          console.error(chalk.red(`Invalid --claude-env format: ${envArg}. Expected KEY=VALUE`))
          process.exit(1)
        }
      } else if (arg === '--chrome') {
        chromeOverride = true
        // We'll add --chrome to claudeArgs after resolving settings default
      } else if (arg === '--no-chrome') {
        chromeOverride = false
        // Happy-specific flag to disable chrome even if default is on
      } else if (arg === '--settings') {
        // Intercept --settings flag - Happy uses this internally for session hooks
        const settingsValue = argsToParse[++i] // consume the value
        console.warn(chalk.yellow(`⚠️  Warning: --settings is used internally by Happy for session tracking.`))
        console.warn(chalk.yellow(`   Your settings file "${settingsValue}" will be ignored.`))
        console.warn(chalk.yellow(`   To configure Claude, edit ~/.claude/settings.json instead.`))
        // Don't pass through to claudeArgs
      } else {
        // Pass unknown arguments through to claude
        unknownArgs.push(arg)
        // Check if this arg expects a value (simplified check for common patterns)
        if (i + 1 < argsToParse.length && !argsToParse[i + 1].startsWith('-')) {
          unknownArgs.push(argsToParse[++i])
        }
      }
    }

    // Add unknown args to claudeArgs
    if (unknownArgs.length > 0) {
      options.claudeArgs = [...(options.claudeArgs || []), ...unknownArgs]
    }

    // Resolve Chrome mode: explicit flag > settings > false
    const { readSettings } = await import('./persistence')
    const settings = await readSettings()
    const chromeEnabled = chromeOverride ?? settings.chromeMode ?? false
    if (chromeEnabled) {
      options.claudeArgs = [...(options.claudeArgs || []), '--chrome']
    }

    // Show Claude help
    if (showHelp) {
      console.log(`
${chalk.bold('happy claude')} - Start Claude Code with Happy mobile & remote control

${chalk.bold('Usage:')}
  happy claude [options] [args]   Start Claude with Happy options or Claude arguments
  happy claude -- <args>          Pass arguments directly to Claude without Happy option parsing

${chalk.bold('Happy Options:')}
  --yolo                          Shortcut for --dangerously-skip-permissions
  --chrome                        Enable Chrome browser access for this session
  --no-chrome                     Disable Chrome even if default is on
  --js-runtime <node|bun>         Use bun or node to spawn Claude Code
  --claude-env <KEY=VALUE>        Pass a custom environment variable to Claude
  --happy-starting-mode <mode>    Starting mode: local | remote
  --started-by <source>           Caller source: daemon | terminal
  -h, --help                      Show this help and Claude Code options
  -v, --version                   Show Happy Next and Claude Code versions

${chalk.bold('Examples:')}
  happy claude
  happy claude --yolo
  happy claude --resume
  happy claude --chrome
  happy claude --js-runtime bun
  happy claude --claude-env ANTHROPIC_BASE_URL=http://127.0.0.1:3456

${chalk.gray('─'.repeat(60))}
${chalk.bold.cyan('Claude Code Options (from `claude --help`):')}
`)
      
      // Run claude --help and display its output
      // Use execFileSync directly with claude CLI for runtime-agnostic compatibility
      try {
        const { claudeCliPath } = await import('./claude/claudeLocal')
        const claudeHelp = execFileSync(claudeCliPath, ['--help'], { encoding: 'utf8' })
        console.log(claudeHelp)
      } catch (e) {
        console.log(chalk.yellow('Could not retrieve claude help. Make sure claude is installed.'))
      }
      
      process.exit(0)
    }

    // Show version
    if (showVersion) {
      await printVersions({ claudeOnly: true })
      process.exit(0)
    }

    // Normal flow - auth and machine setup
    const [
      { authAndSetupMachineIfNeeded },
      { isDaemonRunningCurrentlyInstalledHappyVersion, startDaemonDetached },
      { runClaude },
    ] = await Promise.all([
      import('./ui/auth'),
      import('./daemon/controlClient'),
      import('@/claude/runClaude'),
    ]);
    const {
      credentials
    } = await authAndSetupMachineIfNeeded();

    // Always auto-start daemon for simplicity
    logger.debug('Ensuring Happy background service is running & matches our version...');

    if (!(await isDaemonRunningCurrentlyInstalledHappyVersion())) {
      logger.debug('Starting Happy background service...');
      startDaemonDetached();
      // Give daemon a moment to write PID & port file
      await new Promise(resolve => setTimeout(resolve, 200));
    }

    // Start the CLI
    try {
      await runClaude(credentials, options);
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (isDebug()) {
        console.error(error)
      }
      process.exit(1)
    }
  }
})();


/**
 * Print top-level help for `happy` / `happy --help`
 */
function printTopLevelHelp(): void {
  console.log(`
${chalk.bold('happy')} - Control your AI coding agents from anywhere

${chalk.bold('Usage:')}
  happy <command> [options]

${chalk.bold('Agent Sessions:')}
  happy claude [args]     Start Claude Code session (supports --yolo, --resume, etc.)
  happy codex             Start Codex session
  happy codex resume      Select a Codex session to resume in this directory
  happy gemini            Start Gemini session (ACP)
  happy antigravity       Start Antigravity session (ACP)
  happy deepseek          Start DeepSeek Harness session (ACP)
  happy qoder             Start Qoder session (ACP)
  happy qodercn           Start Qoder CN session (ACP; alias: qoder-cn)

${chalk.bold('Platform & Orchestration:')}
  happy status            Check session bridge, daemon, and auth status
  happy context           Discover machines, providers, models, and permission modes
  happy session           Cross-session discovery and collaboration
  happy subsession        Delegate work to first-class child sessions
  happy exec              Run a shell command across one or more machines
  happy transfer          Copy files or directories between machines
  happy run               Inspect or cancel async exec/transfer runs
  happy schedule          Manage scheduled tasks
  happy emulator          Control Android & iOS emulators (local or remote via --machine)
  happy computer          Control the desktop GUI and live-stream it (local or remote via --machine)

${chalk.bold('Account & System:')}
  happy login [--force]   Authenticate with Happy (shortcut for happy auth login)
  happy logout            Log out and clear local data (shortcut for happy auth logout)
  happy auth              Manage authentication (login / logout / status)
  happy daemon            Manage background service (start / stop / restart / status / enable)
  happy doctor            System diagnostics & troubleshooting (doctor clean)
  happy notify            Send push notification (-p <message> [-t <title>])
  happy update            Upgrade happy to the latest version

${chalk.bold('Global Options:')}
  -h, --help              Show this help message
  -v, --version           Show Happy Next and installed agent CLI versions

${chalk.bold('Examples:')}
  happy claude --yolo     Start Claude with bypassing permissions
  happy claude --resume   Resume a previous Claude session
  happy qodercn           Start Qoder CN session
  happy login --force     Re-authenticate and register machine
  happy doctor            Run diagnostics
`)
}

/**
 * Print Happy Next and installed agent CLI versions
 */
async function printVersions(opts?: { claudeOnly?: boolean }): Promise<void> {
  const versions: { name: string; version: string }[] = [
    { name: 'Happy Next', version: packageJson.version },
  ]

  let checks: { name: string; cmd: string; args: string[] }[];
  if (opts?.claudeOnly) {
    checks = [{ name: 'Claude', cmd: 'claude', args: ['--version'] }]
  } else {
    const [
      { resolveAntigravityCommand },
      { resolveDeepSeekCommand },
      { resolveQoderCommand },
    ] = await Promise.all([
      import('./antigravity/constants'),
      import('./deepseek/constants'),
      import('./qoder/constants'),
    ]);
    checks = [
      { name: 'Claude', cmd: 'claude', args: ['--version'] },
      { name: 'Codex', cmd: 'codex', args: ['--version'] },
      { name: 'Gemini', cmd: 'gemini', args: ['--version'] },
      { name: 'Antigravity', cmd: resolveAntigravityCommand(), args: ['--version'] },
      { name: 'DeepSeek', cmd: resolveDeepSeekCommand(), args: ['--version'] },
      { name: 'Qoder', cmd: resolveQoderCommand(process.env, 'intl'), args: ['--version'] },
      { name: 'Qoder CN', cmd: resolveQoderCommand(process.env, 'cn'), args: ['--version'] },
    ];
  }

  for (const { name, cmd, args: vArgs } of checks) {
    try {
      const ver = execFileSync(cmd, vArgs, { encoding: 'utf-8', timeout: 5000 }).trim()
      versions.push({ name, version: ver })
    } catch {
      // Not installed - skip
    }
  }

  const maxName = Math.max(...versions.map(v => v.name.length))
  for (const { name, version } of versions) {
    console.log(`${chalk.bold(name.padEnd(maxName))}  ${chalk.cyan(version)}`)
  }
}

/**
 * Handle notification command
 */
async function handleNotifyCommand(args: string[]): Promise<void> {
  let message = ''
  let title = ''
  let showHelp = false

  // Parse arguments
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]

    if (arg === '-p' && i + 1 < args.length) {
      message = args[++i]
    } else if (arg === '-t' && i + 1 < args.length) {
      title = args[++i]
    } else if (arg === '-h' || arg === '--help') {
      showHelp = true
    } else {
      console.error(chalk.red(`Unknown argument for notify command: ${arg}`))
      process.exit(1)
    }
  }

  if (showHelp) {
    console.log(`
${chalk.bold('happy notify')} - Send notification

${chalk.bold('Usage:')}
  happy notify -p <message> [-t <title>]    Send notification with custom message and optional title
  happy notify -h, --help                   Show this help

${chalk.bold('Options:')}
  -p <message>    Notification message (required)
  -t <title>      Notification title (optional, defaults to "Happy Next")

${chalk.bold('Examples:')}
  happy notify -p "Deployment complete!"
  happy notify -p "System update complete" -t "Server Status"
  happy notify -t "Alert" -p "Database connection restored"
`)
    return
  }

  if (!message) {
    console.error(chalk.red('Error: Message is required. Use -p "your message" to specify the notification text.'))
    console.log(chalk.gray('Run "happy notify --help" for usage information.'))
    process.exit(1)
  }

  // Load credentials
  const { readCredentials } = await import('./persistence')
  let credentials = await readCredentials()
  if (!credentials) {
    console.error(chalk.red('Error: Not authenticated. Please run "happy auth login" first.'))
    process.exit(1)
  }

  console.log(chalk.blue('📱 Sending push notification...'))

  try {
    // Create API client and send push notification
    const { ApiClient } = await import('./api/api')
    const api = await ApiClient.create(credentials);

    // Use custom title or default to "Happy"
    const notificationTitle = title || 'Happy Next'

    // Send the push notification
    api.push().sendToAllDevices(
      notificationTitle,
      message,
      {
        source: 'cli',
        timestamp: Date.now()
      }
    )

    console.log(chalk.green('✓ Push notification sent successfully!'))
    console.log(chalk.gray(`  Title: ${notificationTitle}`))
    console.log(chalk.gray(`  Message: ${message}`))
    console.log(chalk.gray('  Check your mobile device for the notification.'))

    // Give a moment for the async operation to start
    await new Promise(resolve => setTimeout(resolve, 1000))

  } catch (error) {
    console.error(chalk.red('✗ Failed to send push notification'))
    throw error
  }
}
