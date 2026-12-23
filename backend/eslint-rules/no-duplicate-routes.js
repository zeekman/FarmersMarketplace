/**
 * no-duplicate-routes — reports a METHOD + path registered twice on the same
 * Express router (or app) within one file. Express dispatches to the first
 * registration, so a later one that isn't reached through next() is dead code.
 *
 * Parameter names are ignored: `/:id/restock` and `/:productId/restock` match
 * the same requests. Paths that aren't string literals are skipped.
 *
 * Loaded in CI with `--rulesdir eslint-rules`.
 */
'use strict';

const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'all']);

function literalPath(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0].value.cooked;
  }
  return null;
}

function literalPaths(node) {
  const nodes = node?.type === 'ArrayExpression' ? node.elements : [node];
  return nodes.map(literalPath).filter((path) => path !== null);
}

// Express ignores case and a trailing slash by default.
function normalizePath(path) {
  const normalized = path
    .replace(/:\w+/g, ':')
    .replace(/\/+$/, '')
    .toLowerCase();
  return normalized || '/';
}

// Finds the `<router>.route(path)` at the base of a `.route(path).get().post()` chain.
function findRouteCall(node) {
  let current = node;
  while (current?.type === 'CallExpression' && current.callee.type === 'MemberExpression') {
    if (current.callee.property.name === 'route') return current;
    current = current.callee.object;
  }
  return null;
}

module.exports = {
  meta: {
    type: 'problem',
    docs: { description: 'disallow registering the same METHOD and path twice on one router' },
    schema: [],
    messages: {
      duplicate:
        'Duplicate route {{method}} {{path}} on "{{router}}": already registered on line {{line}}, so this handler is unreachable.',
    },
  },

  create(context) {
    const sourceCode = context.sourceCode ?? context.getSourceCode();
    const seen = new Map(); // scope variable (or name) -> Map(route key -> line)

    // Key on the variable, not its name, so routers in separate functions stay separate.
    function resolveRouter(identifier) {
      let scope = sourceCode.getScope ? sourceCode.getScope(identifier) : context.getScope();
      while (scope) {
        const variable = scope.set.get(identifier.name);
        if (variable) return variable;
        scope = scope.upper;
      }
      return identifier.name;
    }

    return {
      'CallExpression:exit'(node) {
        const { callee } = node;
        if (callee.type !== 'MemberExpression' || callee.computed) return;
        const method = callee.property.name;
        if (!METHODS.has(method)) return;

        const routeCall = findRouteCall(callee.object);
        const router = routeCall ? routeCall.callee.object : callee.object;
        if (router.type !== 'Identifier' || !/(router|app)$/i.test(router.name)) return;
        // `app.get('setting')` reads a setting rather than registering a route.
        if (!routeCall && node.arguments.length < 2) return;

        const routerKey = resolveRouter(router);
        if (!seen.has(routerKey)) seen.set(routerKey, new Map());
        const routes = seen.get(routerKey);

        for (const path of literalPaths((routeCall ?? node).arguments[0])) {
          const key = `${method} ${normalizePath(path)}`;
          const line = callee.property.loc.start.line;
          if (routes.has(key)) {
            context.report({
              node: callee.property,
              messageId: 'duplicate',
              data: { method: method.toUpperCase(), path, router: router.name, line: routes.get(key) },
            });
          } else {
            routes.set(key, line);
          }
        }
      },
    };
  },
};
