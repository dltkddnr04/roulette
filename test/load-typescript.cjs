const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const typescript = require('typescript');

const moduleCache = new Map();

function loadTypeScriptModule(filePath, imports) {
  const resolvedPath = path.resolve(filePath);
  if (!imports && moduleCache.has(resolvedPath)) return moduleCache.get(resolvedPath).exports;

  const module = { exports: {} };
  if (!imports) moduleCache.set(resolvedPath, module);
  const source = fs.readFileSync(resolvedPath, 'utf8');
  const output = typescript
    .transpileModule(source, {
      compilerOptions: {
        module: typescript.ModuleKind.CommonJS,
        target: typescript.ScriptTarget.ES2020,
        esModuleInterop: true,
        experimentalDecorators: true,
      },
      fileName: resolvedPath,
    })
    .outputText.replaceAll('import.meta.url', JSON.stringify(pathToFileURL(resolvedPath).href));
  const localRequire = (request) => {
    if (imports && Object.hasOwn(imports, request)) return imports[request];
    if (!request.startsWith('.')) return require(request);
    const dependency = path.resolve(path.dirname(resolvedPath), request);
    return loadTypeScriptModule(dependency.endsWith('.ts') ? dependency : `${dependency}.ts`);
  };

  new Function('exports', 'module', 'require', output)(module.exports, module, localRequire);
  return module.exports;
}

module.exports = { loadTypeScriptModule };
