// The whole environment a provider's own tool gets when an adapter starts it (scripts/providers/). Only this short list
// is passed on, so a key or token in the user's shell never reaches a tool that did not ask for it. Claude Code has its
// own list with its own certificate variables (lib/claude-env.mjs).
import {certificateFile} from './claude-env.mjs';

const KEEP=Object.freeze({
  posix:Object.freeze(['HOME','USER','LOGNAME','PATH','TMPDIR','LANG','LC_ALL']),
  win32:Object.freeze(['SystemRoot','SystemDrive','USERPROFILE','HOMEDRIVE','HOMEPATH','USERNAME','APPDATA','LOCALAPPDATA','TEMP','TMP','PATH','Path','PATHEXT','COMSPEC']),
});

/**
 * @param {any} config the settings, for the certificate file setup recorded, or null
 * @param {{source?: Record<string, string | undefined>, platform?: string, also?: string[]}} [options]
 *   also: a tool's own variable that says where its folder is, such as CODEX_HOME.
 */
export function toolEnvironment(config,{source=process.env,platform=process.platform,also=[]}={}) {
  const result={};
  for(const name of [...(platform==='win32'?KEEP.win32:KEEP.posix),...also])if(typeof source[name]==='string')result[name]=source[name];
  // The certificate file of a network with its own certificate authority: the shell's, else the one setup recorded.
  const file=[source.SSL_CERT_FILE,config?.claude?.caCertificates].find(value=>certificateFile(value,platform));
  if(file)result.SSL_CERT_FILE=file;
  return result;
}
