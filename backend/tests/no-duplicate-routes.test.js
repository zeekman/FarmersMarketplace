'use strict';

const { RuleTester } = require('eslint');
const rule = require('../eslint-rules/no-duplicate-routes');

const errors = [{ messageId: 'duplicate' }];

new RuleTester({ parserOptions: { ecmaVersion: 2022 } }).run('no-duplicate-routes', rule, {
  valid: [
    "router.post('/:id/restock', h); router.patch('/:id/restock', h);",
    "router.get('/:id', h); router.get('/:id/images', h);",
    "aRouter.get('/', h); bRouter.get('/', h);",
    "function a(router) { router.get('/', h); } function b(router) { router.get('/', h); }",
    "app.get('env'); app.get('env');",
    "cache.get('/x', cb); cache.get('/x', cb);",
    "router.route('/x').get(h).post(h);",
    'router.get(path, h); router.get(path, h);',
  ],
  invalid: [
    { code: "router.post('/:id/restock', auth, h);\nrouter.post('/:id/restock', auth, async () => {});", errors },
    { code: "router.get('/:id/x', h); router.get('/:productId/x', h);", errors },
    { code: "router.get('/x', h); router.get('/X/', h);", errors },
    { code: "router.get('/x', h); router.get(`/x`, h);", errors },
    { code: "router.get(['/a', '/b'], h); router.get('/b', h);", errors },
    { code: "router.get('/x', h); router.route('/x').post(h).get(h);", errors },
  ],
});
