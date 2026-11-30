// Import this first: later imports of `vscode` resolve to ./vscodeStub instead of the real module,
// which only exists inside VS Code.
import Module = require('module');

type Resolve = (request: string, ...rest: unknown[]) => string;
const loader = Module as unknown as { _resolveFilename: Resolve };
const resolve = loader._resolveFilename;
loader._resolveFilename = function (this: unknown, request: string, ...rest: unknown[]) {
  return request === 'vscode' ? require.resolve('./vscodeStub') : resolve.call(this, request, ...rest);
};
