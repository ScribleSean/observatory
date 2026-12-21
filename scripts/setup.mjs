// npm run setup: check prerequisites, write a starter settings file, build the
// dashboard and the glance app on this computer, and start it at login.
// Run it again after `git pull`. `npm run setup -- --dry-run` changes nothing.
// On Linux nothing is built: it installs a systemd user timer (or prints one crontab line) that runs the collector every 5 minutes.
// `--no-login` builds without starting the app. `--no-start` registers the login item without starting it now. `npm run setup -- --remove` removes the login item and stops the app.
import {execFile,spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import * as filesystem from 'node:fs/promises';
import {mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {homedir,hostname} from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {REPO,CONFIG_FILE,loadConfig,parseConfig,defaultDataFolder} from '../lib/config.mjs';
import {sshTransport} from './hub-transport.mjs';
import {importHistory} from './import-history.mjs';
import {certStoreValue,certificateFile,settingsCertificates} from '../lib/claude-env.mjs';
import {runDoctor as checkSetup} from './doctor.mjs';
import {firstReading} from './first-reading.mjs';

const execute=promisify(execFile);
export const LABEL='io.github.observatory.glance';
export const MAC_EXECUTABLE='ObservatoryGlance';
export const WINDOWS_EXECUTABLE='ObservatoryGlance.exe';
export const STARTUP_NAME='ObservatoryGlance';
export const SERVICE_NAME='observatory.service';
export const TIMER_NAME='observatory.timer';
const OLD_EXECUTABLES={darwin:'WorkspaceObservatory',win32:'WorkspaceObservatory.exe'};
// Reading compressed .jsonl.zst logs needs zstd in Node, added in 22.15.
const MIN_NODE=[22,15];
// libuv 1.49 (Node 22.13 to 22.16 and Node 23) reports device 0 for a Windows path but the
// real volume for an open file, so every file identity check fails and readers stay unavailable.
const MIN_NODE_WINDOWS=[22,17];
const MIN_LIBUV_WINDOWS=[1,51];

const atLeast=(version,[major,minor])=>{
  const [a,b]=String(version).split('.').map(Number);
  return a>major || (a===major && b>=minor);
};
export const minimumNode=(platform=process.platform)=>(platform==='win32'?MIN_NODE_WINDOWS:MIN_NODE).join('.');

export function nodeSupported(version=process.versions.node,platform=process.platform,libuv=process.versions.uv) {
  if(platform!=='win32')return atLeast(version,MIN_NODE);
  return atLeast(version,MIN_NODE_WINDOWS) && atLeast(libuv,MIN_LIBUV_WINDOWS);
}

export function paths(platform=process.platform,repo=REPO,home=homedir(),environment=process.env) {
  if(platform==='darwin') {
    const app=path.join(repo,'build','Observatory.app');
    return {app,executable:path.join(app,'Contents','MacOS',MAC_EXECUTABLE),settings:path.join(app,'Contents','Resources','glance.json'),
      launchAgent:path.join(home,'Library','LaunchAgents',`${LABEL}.plist`)};
  }
  if(platform==='linux') {
    const configured=environment.XDG_CONFIG_HOME;
    const unitFolder=path.join(configured && path.posix.isAbsolute(configured)?configured:path.join(home,'.config'),'systemd','user');
    return {unitFolder,service:path.join(unitFolder,SERVICE_NAME),timer:path.join(unitFolder,TIMER_NAME)};
  }
  const folder=path.win32.join(repo,'build','windows');
  const windir=environment.WINDIR || environment.SystemRoot || 'C:\\Windows';
  return {app:folder,executable:path.win32.join(folder,WINDOWS_EXECUTABLE),settings:path.win32.join(folder,'glance.json'),
    compiler:path.win32.join(windir,'Microsoft.NET','Framework64','v4.0.30319','csc.exe')};
}

const xml=value=>String(value).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');

const START_MENU_LINK="(Join-Path ([Environment]::GetFolderPath('Programs')) 'Observatory.lnk')";
// PowerShell also ends a quoted string at the curly single quotes, so double those too.
const psQuote=value=>"'"+String(value).replace(/['\u2018-\u201B]/g,quote=>quote+quote)+"'";

export function startMenuShortcut(executable) {
  return [
    `$link=(New-Object -ComObject WScript.Shell).CreateShortcut(${START_MENU_LINK})`,
    `$link.TargetPath=${psQuote(executable)}`,
    `$link.WorkingDirectory=${psQuote(path.win32.dirname(executable))}`,
    `$link.IconLocation=${psQuote(executable+',0')}`,
    `$link.Description='Observatory'`,
    '$link.Save()',
  ].join('; ');
}

export function infoPlist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${LABEL}</string>
<key>CFBundleName</key><string>Observatory</string>
<key>CFBundleExecutable</key><string>${MAC_EXECUTABLE}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleIconFile</key><string>Observatory</string>
<key>CFBundleShortVersionString</key><string>2.0</string>
<key>LSMinimumSystemVersion</key><string>13.0</string>
<key>LSUIElement</key><true/>
</dict></plist>
`;
}

export function launchAgent(executable) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array><string>${xml(executable)}</string></array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><false/>
<key>ProcessType</key><string>Interactive</string>
</dict></plist>
`;
}

// systemd reads $ and % in a command line, so both are doubled inside its double quotes. An
// Environment= line expands % only, so $ stays as it is there. A newline would end the line, so a
// path with one is refused.
const unitText=value=>{const text=String(value);if(/[\r\n]/.test(text))throw Error('A path for the systemd unit cannot hold a line break');return text;};
const unitQuote=value=>'"'+unitText(value).replace(/[\\"]/g,'\\$&').replace(/[$%]/g,'$&$&')+'"';
const envQuote=value=>'"'+unitText(value).replace(/[\\"]/g,'\\$&').replace(/%/g,'%%')+'"';

export function systemdService(node,repo=REPO,configFile=CONFIG_FILE) {
  return `[Unit]
Description=Observatory: collect usage and combine computers

[Service]
Type=oneshot
WorkingDirectory=${unitText(repo).replace(/%/g,'%%')}
Environment=${envQuote('OBSERVATORY_CONFIG='+unitText(configFile))}
Environment=${envQuote('PATH='+[path.posix.dirname(unitText(node)),'/usr/local/bin','/usr/bin','/bin'].join(':'))}
ExecStart=${unitQuote(node)} ${unitQuote(path.posix.join(repo,'scripts','tick.mjs'))}
`;
}

export function systemdTimer() {
  return `[Unit]
Description=Run Observatory every 5 minutes

[Timer]
OnBootSec=1min
OnUnitActiveSec=5min
Unit=${SERVICE_NAME}

[Install]
WantedBy=timers.target
`;
}

const shellWord=value=>"'"+String(value).replace(/'/g,"'\\''")+"'";

// For a computer with no systemd user session: the one line to add with `crontab -e`.
export function crontabLine(node,repo=REPO,configFile=CONFIG_FILE) {
  return `*/5 * * * * cd ${shellWord(repo)} && OBSERVATORY_CONFIG=${shellWord(configFile)} ${shellWord(node)} scripts/tick.mjs >/dev/null 2>&1`;
}

// A network with its own certificate authority: the certificate file this shell points claude or OpenSSL at, and the
// certificate store it picks for claude (CLAUDE_CODE_CERT_STORE), recorded in the user's settings file
// (claude.caCertificates, claude.certStore) so the apps' claude processes, started without this shell, trust the same
// (lib/claude-env.mjs). What the shell lacks is taken from the "env" block of Claude Code's own settings file, which is
// only read. Only a file that exists and holds a certificate is recorded. No path and nothing of that file is printed.
export async function recordCertificates(configFile,{source=process.env,platform=process.platform,dryRun=false,step=()=>{},log=()=>{},
  claudeSettings=claudeSettingsPath(source)}={}) {
  const raw=JSON.parse(await readFile(configFile,'utf8'));
  const recorded=raw?.claude?.caCertificates;
  let own={file:null,store:null};
  try {own=settingsCertificates(JSON.parse(await readFile(claudeSettings,'utf8')),platform);}catch {}
  // The variable claude reads wins, from the shell and then from Claude Code's settings. OpenSSL's variable is last.
  const shell=name=>certificateFile(source[name],platform)?source[name]:null;
  const found=shell('NODE_EXTRA_CA_CERTS') ?? own.file ?? shell('SSL_CERT_FILE');
  const store=certStoreValue(source.CLAUDE_CODE_CERT_STORE) ?? own.store;
  const next={...raw.claude};
  if(found && found!==recorded) {
    step(`${dryRun?'would record':'recorded'} your certificate file for Claude Code in the settings file (claude.caCertificates)`);
    next.caCertificates=found;
  }
  if(store && store!==raw?.claude?.certStore) {
    step(`${dryRun?'would record':'recorded'} your certificate store for Claude Code in the settings file (claude.certStore)`);
    next.certStore=store;
  }
  if(next.caCertificates!==recorded || next.certStore!==raw?.claude?.certStore) {
    if(dryRun)return 'would-record';
    raw.claude=next;
    await writeFile(configFile,JSON.stringify(raw,null,2)+'\n');
    return 'recorded';
  }
  if(typeof recorded==='string' && !certificateFile(recorded,platform)) {
    log('  Note: the certificate file under claude.caCertificates is missing. Set NODE_EXTRA_CA_CERTS to your network\'s certificate file and run setup again.');
    return 'missing';
  }
  return found || store?'kept':'none';
}

export function glanceSettings(config,node=process.execPath,repo=REPO,configFile=CONFIG_FILE) {
  return {node,repo,config:configFile,dataFolder:config.dataFolder,port:config.dashboard.port};
}

// The PATH entry for node, not the resolved file: a version manager or Homebrew
// upgrade removes the versioned folder that process.execPath points into.
export async function stableNode(platform=process.platform) {
  const found=platform==='win32'?await quiet('where.exe',['node']):await quiet('/bin/sh',['-lc','command -v node']);
  const first=found?.split(/\r?\n/).map(line=>line.trim()).find(line=>path.isAbsolute(line));
  return first && existsSync(first)?first:process.execPath;
}

export function claudeSettingsPath(environment=process.env) {
  const configured=environment.CLAUDE_CONFIG_DIR;
  return path.join(configured && path.isAbsolute(configured)?configured:path.join(homedir(),'.claude'),'settings.json');
}

export async function leftoverStatusline(settingsPath) {
  let settings;
  try {settings=JSON.parse(await readFile(settingsPath,'utf8'));}catch {return null;}
  const command=settings?.statusLine?.command;
  if(typeof command!=='string')return null;
  return [...command.matchAll(/"([^"]+)"/g)].map(match=>match[1]).find(value=>value.endsWith('claude-statusline-bridge.mjs')) ?? null;
}

export async function computerName(platform=process.platform,environment=process.env) {
  const raw=platform==='darwin'?await quiet('/usr/sbin/scutil',['--get','ComputerName']):platform==='linux'?hostname():environment.COMPUTERNAME;
  // oxlint-disable-next-line no-control-regex -- control characters are removed on purpose
  const name=typeof raw==='string'?raw.replace(/[\u0000-\u001f\u007f]/g,'').trim().slice(0,40):'';
  return name || (platform==='win32'?'PC':platform==='linux'?'Linux':'Mac');
}

async function quiet(file,args,options={}) {
  try {return (await execute(file,args,{windowsHide:true,timeout:120000,maxBuffer:8_000_000,...options})).stdout;}
  catch {return null;}
}

async function activityWatchUp() {
  try {return (await fetch('http://127.0.0.1:5600/api/0/info',{signal:AbortSignal.timeout(2000)})).ok;}
  catch {return false;}
}

async function oldAppRunning(platform) {
  const name=OLD_EXECUTABLES[platform];
  if(platform==='darwin')return (await quiet('/usr/bin/pgrep',['-x',name]))!==null;
  const list=await quiet('tasklist.exe',['/FI',`IMAGENAME eq ${name}`,'/NH']);
  return typeof list==='string' && list.toLowerCase().includes(name.toLowerCase());
}

function npm(args) {
  return new Promise((resolve,reject)=>{
    const child=spawn(process.platform==='win32'?'npm.cmd':'npm',args,{cwd:REPO,stdio:'inherit',shell:process.platform==='win32'});
    child.once('error',reject);
    child.once('close',code=>code===0?resolve():reject(Error(`npm ${args.join(' ')} failed`)));
  });
}

async function stopMacApp() {
  const service=`gui/${process.getuid()}/${LABEL}`;
  await quiet('/bin/launchctl',['bootout',service]);
  // bootout returns before the old job has gone.
  for(let attempt=0;attempt<20;attempt++) {
    if(await quiet('/bin/launchctl',['print',service])===null)return;
    await new Promise(resolve=>setTimeout(resolve,250));
  }
  throw Error('The menu bar app did not stop. Quit it and run setup again.');
}

export const SIGNING_NAME='Observatory Local Signing';

// macOS remembers privacy answers per code signature. An ad-hoc signature changes with
// every build, so each reinstall would ask again. A local self-signed identity stays the
// same across builds. It lives in its own keychain file in the data folder, so the login
// keychain and its trust settings are untouched and signing never prompts.
export async function signingIdentity(dataFolder,{fs=filesystem,run=execute}={}) {
  const folder=path.join(dataFolder,'private-signing');
  const keychain=path.join(folder,'observatory-signing.keychain-db');
  const secret=path.join(folder,'keychain-password');
  await fs.mkdir(folder,{recursive:true,mode:0o700});
  await fs.chmod(folder,0o700);
  const usable=async password=>{
    try {
      await fs.access(keychain);
      await run('/usr/bin/security',['unlock-keychain','-p',password,keychain]);
      const {stdout}=await run('/usr/bin/security',['find-identity','-p','codesigning',keychain]);
      return String(stdout).includes(SIGNING_NAME);
    } catch {return false;}
  };
  let password=null;
  try {password=(await fs.readFile(secret,'utf8')).trim();}catch {}
  if(password && await usable(password))return {name:SIGNING_NAME,keychain};
  // Start again from nothing. The password file is written last, so a half-made keychain
  // is never mistaken for a finished one.
  await fs.rm(secret,{force:true});
  await fs.rm(keychain,{force:true});
  password=randomBytes(24).toString('hex');
  const listed=text=>String(text??'').split('\n').map(line=>line.trim().replace(/^"|"$/g,'')).filter(Boolean);
  const before=listed((await run('/usr/bin/security',['list-keychains','-d','user'])).stdout);
  const work=await fs.mkdtemp(path.join(folder,'new-'));
  try {
    const config=path.join(work,'cert.cnf'),key=path.join(work,'key.pem'),cert=path.join(work,'cert.pem'),bundle=path.join(work,'id.p12');
    await fs.writeFile(config,['[req]','distinguished_name=dn','x509_extensions=ext','prompt=no','[dn]',`CN=${SIGNING_NAME}`,
      '[ext]','basicConstraints=critical,CA:false','keyUsage=critical,digitalSignature','extendedKeyUsage=critical,codeSigning',''].join('\n'));
    await run('/usr/bin/openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','3650','-config',config]);
    await run('/usr/bin/openssl',['pkcs12','-export','-inkey',key,'-in',cert,'-out',bundle,'-passout',`pass:${password}`,'-name',SIGNING_NAME]);
    await run('/usr/bin/security',['create-keychain','-p',password,keychain]);
    await run('/usr/bin/security',['set-keychain-settings',keychain]);
    await run('/usr/bin/security',['unlock-keychain','-p',password,keychain]);
    await run('/usr/bin/security',['import',bundle,'-k',keychain,'-P',password,'-T','/usr/bin/codesign']);
    await run('/usr/bin/security',['set-key-partition-list','-S','apple-tool:,apple:','-s','-k',password,keychain]);
  } catch(error) {
    await fs.rm(keychain,{force:true});
    throw error;
  } finally {
    await fs.rm(work,{recursive:true,force:true});
    // Keep the new keychain out of the user's search list, even after a failure.
    const after=listed((await run('/usr/bin/security',['list-keychains','-d','user'])).stdout);
    if(after.join('\n')!==before.join('\n') && before.length)await run('/usr/bin/security',['list-keychains','-d','user','-s',...before]);
  }
  await fs.writeFile(secret,password+'\n',{mode:0o600});
  return {name:SIGNING_NAME,keychain};
}

export async function installMacApp(target,settings,{fs=filesystem,run=execute,stop=stopMacApp,signing=null,log=console.log}={}) {
  await fs.mkdir(path.dirname(target.app),{recursive:true});
  const folder=await fs.mkdtemp(`${target.app}.staging-`);
  const staged=path.join(folder,'Observatory.app');
  const previous=path.join(folder,'previous.app');
  const executable=path.join(staged,'Contents','MacOS',MAC_EXECUTABLE);
  const plist=path.join(staged,'Contents','Info.plist');
  let keepBackup=false;
  try {
    await fs.mkdir(path.dirname(executable),{recursive:true});
    await fs.mkdir(path.join(staged,'Contents','Resources'),{recursive:true});
    await fs.writeFile(plist,infoPlist());
    await run('/usr/bin/xcrun',['swiftc','-O','-swift-version','5',path.join(REPO,'glance','mac','Glance.swift'),'-o',executable],{timeout:300000});
    await fs.writeFile(path.join(staged,'Contents','Resources','glance.json'),settings);
    await fs.copyFile(path.join(REPO,'glance','icons','Observatory.icns'),path.join(staged,'Contents','Resources','Observatory.icns'));
    await fs.access(executable,filesystem.constants.X_OK);
    if(!(await fs.stat(executable)).isFile() || !(await fs.stat(plist)).isFile())
      throw Error('The staged app is missing its executable or Info.plist.');
    // Sign last so the signature covers glance.json too, and refuse a failed signature.
    let signed=false;
    if(signing) {
      try {await run('/usr/bin/codesign',['--force','--sign',signing.name,'--keychain',signing.keychain,staged]);signed=true;}
      catch {log('  Signing with the local identity failed, so this build is signed ad hoc.');}
    }
    if(!signed)await run('/usr/bin/codesign',['--force','--sign','-',staged]);
    await run('/usr/bin/codesign',['--verify','--strict',staged]);
    await stop();
    let hadPrevious=false;
    try {await fs.rename(target.app,previous);hadPrevious=true;}
    catch(error) {if(error.code!=='ENOENT')throw error;}
    try {await fs.rename(staged,target.app);}
    catch(error) {
      if(hadPrevious) {
        try {await fs.rename(previous,target.app);}
        catch(restoreError) {
          keepBackup=true;
          throw new AggregateError([error,restoreError],`App replacement and rollback failed. The old app is preserved at ${previous}.`);
        }
      }
      throw error;
    }
  } finally {
    if(!keepBackup)await fs.rm(folder,{recursive:true,force:true});
  }
}

// systemd --user needs a session bus. Without one (a container, or a login with no user manager) cron is the fallback.
async function systemdUserAvailable() {
  return (await quiet('systemctl',['--user','show-environment']))!==null;
}
// A user timer stops at logout unless lingering is on. That is a system setting, so setup only says so.
async function lingerOff() {
  return /Linger=no/.test(await quiet('loginctl',['show-user',String(process.getuid()),'--property=Linger']) ?? '');
}

async function checkSpokes(config,{dryRun,step,log}) {
  if(config.role==='hub') for(const spoke of config.hub.spokes) {
    if(spoke.off) {step(`${spoke.name}: off in the settings, not reached`);continue;}
    if(dryRun) {step(`would check SSH to ${spoke.name} (${spoke.ssh})`);continue;}
    try {await sshTransport().pull(spoke);step(`${spoke.name}: reached over SSH and read its snapshot`);}
    catch(error) {log(`  Note: ${spoke.name} (${spoke.ssh}): ${error.message}. Check that "ssh ${spoke.ssh}" works without a password prompt, and that setup has run there.`);}
  }
}

const indented=text=>text.trimEnd().split('\n').map(line=>`      ${line}`).join('\n');

// One reading before the app or the timer starts, so the two never read at once and the first panel has numbers.
// It can only add lines here: whatever goes wrong, setup carries on.
async function takeFirstReading(config,{act,log,readFirst}) {
  await act('take a first reading of each limit',async()=>{
    try {for(const line of await readFirst(config))log(`    ${line}`);}
    catch {log('    Not read yet. Observatory reads them when it runs.');}
  });
}

async function setupLinux(config,configFile,{dryRun,login,start,step,act,log,hasSystemd,lingerIsOff,readFirst}) {
  const target=paths('linux');
  const node=await stableNode('linux');
  const repo=REPO,settings=path.resolve(configFile);
  await checkSpokes(config,{dryRun,step,log});
  await takeFirstReading(config,{act,log,readFirst});
  if(!login) {step('left the timer unchanged (--no-login)');return;}
  if(await hasSystemd()) {
    const service=systemdService(node,repo,settings),timer=systemdTimer();
    await act(`write the systemd user timer to ${target.unitFolder} (runs every 5 minutes)`,async()=>{
      await mkdir(target.unitFolder,{recursive:true});
      await writeFile(target.service,service);
      await writeFile(target.timer,timer);
      await execute('systemctl',['--user','daemon-reload']);
      await execute('systemctl',['--user','enable',...(start?['--now']:[]),TIMER_NAME]);
    });
    if(dryRun) {
      log(`    ${SERVICE_NAME}:\n${indented(service)}`);
      log(`    ${TIMER_NAME}:\n${indented(timer)}`);
    }
    if(await lingerIsOff())log('  Note: run "loginctl enable-linger $USER" once so the timer keeps running when nobody is logged in.');
  } else {
    step('systemd user services are not available here, so nothing is scheduled. Add this line with "crontab -e":');
    log(`    ${crontabLine(node,repo,settings)}`);
  }
}

export async function setup({dryRun=false,login=true,start=true,platform=process.platform,log=console.log,hasSystemd=systemdUserAvailable,lingerIsOff=lingerOff,
  readFirst=firstReading,runDoctor=checkSetup}={}) {
  const step=(text)=>log(`- ${text}`);
  const act=async(text,action)=>{step(dryRun?`would ${text}`:text);if(!dryRun)return action();};
  if(!['darwin','win32','linux'].includes(platform))throw Error('Observatory runs on macOS, Windows and Linux only.');
  if(!nodeSupported(process.versions.node,platform))throw Error(`Node ${minimumNode(platform)} or later is required. This is Node ${process.versions.node}.`);
  step(`Node ${process.versions.node}`);

  const configFile=process.env.OBSERVATORY_CONFIG || CONFIG_FILE;
  let config;
  if(!existsSync(configFile)) {
    const example=JSON.parse(await readFile(path.join(REPO,'observatory.config.example.json'),'utf8'));
    example.device.name=await computerName(platform);
    // Linux has no screen time reader, and the sample list of sources is the Mac one.
    if(platform==='linux')example.sources.screenTime=false;
    await act('write observatory.config.json with every source on (edit it any time)',()=>
      writeFile(configFile,JSON.stringify(example,null,2)+'\n',{flag:'wx'}));
    config=dryRun?parseConfig(example,{platform}):await loadConfig(configFile,{platform});
  } else config=await loadConfig(configFile,{platform});
  if(existsSync(configFile) && await recordCertificates(configFile,{platform,dryRun,step,log})==='recorded')config=await loadConfig(configFile,{platform});
  step(`Settings: ${config.device.name}, ${config.role==='hub'?`combining with ${config.hub.spokes.map(spoke=>spoke.name).join(', ')}`:'this computer'}, sources on: ${Object.entries(config.sources).filter(([,on])=>on).map(([key])=>key).join(', ') || 'none'}`);

  if(platform!=='linux' && config.dataFolder===defaultDataFolder(platform) && await oldAppRunning(platform)) {
    const message='The older Observatory app is running and writes the same files. Quit it (and turn off its login item) first, then run setup again.';
    if(!dryRun)throw Error(message);
    log(`  Note: ${message}`);
  }
  try {
    const settingsPath=claudeSettingsPath();
    if(await leftoverStatusline(settingsPath))
      log(`  Note: Claude Code's status line still runs Observatory's status line bridge, which was removed. Delete the "statusLine" entry in ${settingsPath} to turn it off. Observatory does not need it.`);
  } catch {}
  if(platform!=='linux' && config.sources.screenTime && !await activityWatchUp())
    log('  Note: ActivityWatch is not answering on 127.0.0.1:5600. Screen time stays Unknown until it runs.');

  // A Linux computer only collects: no dashboard build, no tray app, no native code.
  if(platform==='linux') {
    await setupLinux(config,configFile,{dryRun,login,start,step,act,log,hasSystemd,lingerIsOff,readFirst});
    if(dryRun) {log('Dry run: nothing was changed.');return;}
    log('Checking this computer:');
    try {await runDoctor({log,configFile});}catch {}
    log('Done. This computer collects every 5 minutes. A Mac or Windows hub reads it over SSH once it is listed under hub.spokes there.');
    return;
  }
  if(!existsSync(path.join(REPO,'node_modules','vite')))await act('install build tools with npm ci',()=>npm(['ci']));
  await act('build the dashboard into dist/dashboard',()=>npm(['run','build']));
  // Before the app build: the Mac install stops the running app, so nothing that can fail
  // should sit between that stop and the restart below.
  await act('import limit history kept by earlier versions',async()=>{
    const report=await importHistory(config);
    const added=report.reduce((total,row)=>total+row.added,0);
    if(added)log(`  Imported ${added} earlier limit readings.`);
  });

  const target=paths(platform);
  if(platform==='darwin') {
    await act(`build the menu bar app at ${path.relative(REPO,target.app)}`,async()=>{
      if(await quiet('/usr/bin/xcrun',['--find','swiftc'])===null)
        throw Error('The Swift compiler is missing. Install the Xcode Command Line Tools with: xcode-select --install');
      const settings=JSON.stringify(glanceSettings(config,await stableNode(platform),REPO,path.resolve(configFile)),null,2)+'\n';
      let signing=null;
      try {signing=await signingIdentity(config.dataFolder);}
      catch {log('  Could not make the local signing identity, so this build is signed ad hoc and macOS may ask for permissions again.');}
      await installMacApp(target,settings,{...(login?{}:{stop:async()=>{}}),signing,log});
    });
  } else {
    await act(`build the tray app at ${path.relative(REPO,target.app)}`,async()=>{
      if(!existsSync(target.compiler))throw Error(`The .NET Framework C# compiler was not found at ${target.compiler}.`);
      await mkdir(target.app,{recursive:true});
      // Windows locks a running program file, so stop the tray app before replacing it.
      await quiet('taskkill.exe',['/IM',WINDOWS_EXECUTABLE,'/F']);
      await execute(target.compiler,['/nologo','/target:winexe','/optimize+',`/out:${target.executable}`,
        `/win32icon:${path.win32.join(REPO,'glance','icons','Observatory.ico')}`,
        '/r:System.Windows.Forms.dll','/r:System.Drawing.dll','/r:System.Web.Extensions.dll',
        path.win32.join(REPO,'glance','windows','Glance.cs')],{windowsHide:true,timeout:300000});
    });
  }
  if(platform!=='darwin' || dryRun)await act('write the app settings (glance.json)',async()=>{
    await writeFile(target.settings,JSON.stringify(glanceSettings(config,await stableNode(platform),REPO,path.resolve(configFile)),null,2)+'\n');
  });

  await checkSpokes(config,{dryRun,step,log});

  // A Start menu entry, so Windows search finds the app with its icon, with or without the login item.
  // It is a convenience: if a locked-down PC refuses it, setup carries on.
  if(platform!=='darwin') await act('add Observatory to the Start menu',async()=>{
    if(await quiet('powershell.exe',['-NoProfile','-NonInteractive','-Command',startMenuShortcut(target.executable)])===null)
      log('  Note: could not add the Start menu entry.');
  });
  await takeFirstReading(config,{act,log,readFirst});
  if(!login)step('left the login item unchanged (--no-login)');
  else if(platform==='darwin') {
    await act('start the menu bar app now and at login',async()=>{
      await mkdir(path.dirname(target.launchAgent),{recursive:true});
      await writeFile(target.launchAgent,launchAgent(target.executable));
      const domain=`gui/${process.getuid()}`;
      let failure=null;
      for(let attempt=0;attempt<5;attempt++) {
        try {await execute('/bin/launchctl',['bootstrap',domain,target.launchAgent]);failure=null;break;}
        catch(error) {failure=error;await new Promise(resolve=>setTimeout(resolve,500));}
      }
      if(failure)throw Error('launchctl could not start the menu bar app. Log out and in, or run setup again.');
    });
  } else {
    await act(start?'start the tray app now and at login':'start the tray app at login (not now)',async()=>{
      await quiet('taskkill.exe',['/IM',WINDOWS_EXECUTABLE,'/F']);
      await execute('reg.exe',['add','HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run','/v',STARTUP_NAME,'/t','REG_SZ','/d',`"${target.executable}"`,'/f'],{windowsHide:true});
      // Started from a remote or background session, the tray icon would not appear on the desktop
      if(start)spawn(target.executable,[],{detached:true,stdio:'ignore'}).unref();
    });
    if(!start)log(`  Start it now by opening ${target.executable}, or sign out and back in.`);
  }
  if(dryRun) {log('Dry run: nothing was changed.');return;}
  log('Checking this computer:');
  try {await runDoctor({log,configFile});}catch {}
  log(`Done. Dashboard: http://127.0.0.1:${config.dashboard.port} (use Open dashboard in the ${platform==='darwin'?'menu bar':'tray'} menu).`);
}

export async function remove({platform=process.platform,log=console.log,dryRun=false}={}) {
  const target=paths(platform);
  if(dryRun) {
    log(platform==='linux'?`Would stop and delete ${TIMER_NAME} and ${SERVICE_NAME} in ${target.unitFolder}. Dry run: nothing was changed.`
      :'Would remove the login item and stop the app. Dry run: nothing was changed.');
    return;
  }
  if(platform==='linux') {
    await quiet('systemctl',['--user','disable','--now',TIMER_NAME]);
    await rm(target.timer,{force:true});
    await rm(target.service,{force:true});
    await quiet('systemctl',['--user','daemon-reload']);
    log('Removed the timer and stopped it. If you added the crontab line instead, delete it with "crontab -e". Your data folder and settings file are unchanged.');
    return;
  }
  if(platform==='darwin') {
    await quiet('/bin/launchctl',['bootout',`gui/${process.getuid()}/${LABEL}`]);
    await rm(target.launchAgent,{force:true});
  } else {
    await quiet('reg.exe',['delete','HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run','/v',STARTUP_NAME,'/f']);
    await quiet('powershell.exe',['-NoProfile','-NonInteractive','-Command',`Remove-Item -LiteralPath ${START_MENU_LINK} -Force -ErrorAction SilentlyContinue`]);
    await quiet('taskkill.exe',['/IM',WINDOWS_EXECUTABLE,'/F']);
  }
  log('Removed the login item and stopped the app. Your data folder and settings file are unchanged.');
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    if(process.argv.includes('--remove'))await remove({dryRun:process.argv.includes('--dry-run')});
    else await setup({dryRun:process.argv.includes('--dry-run'),login:!process.argv.includes('--no-login'),start:!process.argv.includes('--no-start')});
  } catch(error) {
    console.error(`Setup stopped: ${error.message}`);
    process.exitCode=1;
  }
}

