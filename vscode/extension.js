// VS Code side of jirallm's links (vscode://jirallm.jirallm-sessions/…): /resume and /focus a Claude
// session's terminal, /handle a Slack tag or a ticket. The handling lives in handler.js, loaded fresh
// for every link from the jirallm install that packed this extension (source.json), so `jirallm upgrade`
// changes it without an extension host restart; the copy packed with the extension is the fallback.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');

/** The newest handler: the installed jirallm's vscode/handler.js, else the packed one. */
function handler() {
  let file = path.join(__dirname, 'handler.js');
  try {
    const { dir } = JSON.parse(fs.readFileSync(path.join(__dirname, 'source.json'), 'utf8'));
    const installed = dir && path.join(dir, 'handler.js');
    if (installed && fs.existsSync(installed)) file = installed;
  } catch {
    // An extension packed before source.json: the packed handler.
  }
  delete require.cache[require.resolve(file)];
  return require(file);
}

exports.activate = (context) => {
  try {
    handler().log(`activated in ${vscode.workspace.name ?? '(no folder)'}`);
  } catch {
    // Logging is a bonus.
  }
  context.subscriptions.push(
    vscode.window.registerUriHandler({
      async handleUri(uri) {
        try {
          await handler().handleUri(vscode, uri);
        } catch (err) {
          vscode.window.showErrorMessage(`jirallm: ${err && err.message ? err.message : err}`);
        }
      },
    })
  );
};

exports.deactivate = () => {};
