import * as crypto from 'crypto';
import * as vscode from 'vscode';

export interface PanelState {
  role: 'off' | 'hub' | 'peer';
  port: number;
  urls: { label: string; url: string }[];
  /** Devices with the web page open; unknown until a joined window hears from the hub. */
  clients?: number;
  windows: { name: string; self: boolean }[];
  error?: string;
  autoStart: boolean;
}

export type PanelMessage =
  | { type: 'start' }
  | { type: 'stop' }
  | { type: 'copy'; url: string }
  | { type: 'open'; url: string }
  | { type: 'regenerate' }
  | { type: 'settings' }
  | { type: 'log' }
  | { type: 'autoStart'; value: boolean };

/** The Remote Control view in the activity bar. */
export class PanelProvider implements vscode.WebviewViewProvider {
  static readonly viewId = 'remoteControl.panel';
  private view?: vscode.WebviewView;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly getState: () => PanelState,
    private readonly onMessage: (message: PanelMessage) => void,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage((message: { type?: string }) => {
      if (message?.type === 'ready') {
        this.refresh();
      } else if (message?.type) {
        this.onMessage(message as PanelMessage);
      }
    });
    view.onDidChangeVisibility(() => this.refresh());
    view.onDidDispose(() => (this.view = undefined));
  }

  refresh(): void {
    if (this.view?.visible) {
      void this.view.webview.postMessage({ type: 'state', state: this.getState() });
    }
  }

  private html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = crypto.randomBytes(16).toString('base64');
    const uri = (...parts: string[]) => webview.asWebviewUri(vscode.Uri.joinPath(media, ...parts)).toString();
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${uri('panel.css')}">
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${uri('vendor', 'qrcode.js')}"></script>
<script nonce="${nonce}" src="${uri('panel.js')}"></script>
</body>
</html>`;
  }
}
