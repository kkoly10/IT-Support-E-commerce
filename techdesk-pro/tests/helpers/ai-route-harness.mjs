import fs from 'node:fs/promises'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as aiBoundary from '../../lib/ai/openai.js'

const appRoot = fileURLToPath(new URL('../../', import.meta.url))

// Stateful doubles for the external boundaries. Routes and their business
// validators execute unchanged; no database, model or network is contacted.
export function aiDatabase(seed = {}) {
  const tables = structuredClone({
    tickets: [], ticket_messages: [], document_jobs: [], organizations: [],
    monthly_reports: [], ticket_ratings: [], training_assignment_status: [],
    ...seed,
  })
  const writes = [], operations = [], storageCalls = []
  const failures = [], files = new Map(), artifacts = new Map()
  const db = {
    tables, writes, operations, storageCalls, files, artifacts,
    failNext(table, action, predicate = () => true) { failures.push({ table, action, predicate }) },
    from(table) {
      tables[table] ||= []
      let action = 'select', values, selectOptions, upsertOptions, single = false, result
      let limit = Infinity, sort
      const filters = []
      const query = {
        select(_columns, options) { selectOptions = options; return query },
        eq(key, value) { filters.push(row => row[key] === value); return query },
        gte(key, value) { filters.push(row => row[key] >= value); return query },
        lt(key, value) { filters.push(row => row[key] < value); return query },
        in(key, values) { filters.push(row => values.includes(row[key])); return query },
        order(key, options = {}) { sort = { key, ascending: options.ascending !== false }; return query },
        limit(value) { limit = value; return query },
        single() { single = true; return query },
        maybeSingle() { single = true; return query },
        insert(payload) { action = 'insert'; values = payload; return query },
        update(payload) { action = 'update'; values = payload; return query },
        upsert(payload, options = {}) { action = 'upsert'; values = payload; upsertOptions = options; return query },
        then(resolve, reject) {
          if (!result) {
            operations.push({ table, action, values: structuredClone(values) })
            const failure = failures.findIndex(item => item.table === table && item.action === action && item.predicate(values))
            if (failure !== -1) {
              failures.splice(failure, 1)
              result = { data: null, error: { code: 'QA_BOUNDARY_FAILURE', message: 'Injected persistence failure' } }
            } else {
              let rows = tables[table].filter(row => filters.every(filter => filter(row)))
              if (sort) rows = [...rows].sort((a, b) => String(a[sort.key]).localeCompare(String(b[sort.key])) * (sort.ascending ? 1 : -1))
              rows = rows.slice(0, limit)
              if (action === 'insert') {
                rows = (Array.isArray(values) ? values : [values]).map((value, index) => ({ id: `qa-${table}-${tables[table].length + index + 1}`, ...structuredClone(value) }))
                tables[table].push(...rows)
              }
              if (action === 'update') for (const row of rows) Object.assign(row, structuredClone(values))
              if (action === 'upsert') {
                const keys = (upsertOptions.onConflict || 'id').split(',')
                rows = (Array.isArray(values) ? values : [values]).map(value => {
                  let row = tables[table].find(existing => keys.every(key => existing[key] === value[key]))
                  if (row) Object.assign(row, structuredClone(value))
                  else { row = structuredClone(value); tables[table].push(row) }
                  return row
                })
              }
              if (action !== 'select') writes.push({ table, action, values: structuredClone(values) })
              result = { data: selectOptions?.head ? null : structuredClone(single ? rows[0] || null : rows), count: rows.length, error: null }
            }
          }
          return Promise.resolve(result).then(resolve, reject)
        },
      }
      return query
    },
    storage: {
      from(bucket) {
        return {
          async download(filePath) {
            storageCalls.push({ action: 'download', bucket, path: filePath })
            return files.has(filePath)
              ? { data: files.get(filePath), error: null }
              : { data: null, error: { message: 'QA file not found' } }
          },
          async upload(filePath, contents) {
            storageCalls.push({ action: 'upload', bucket, path: filePath })
            const failure = failures.findIndex(item => item.table === bucket && item.action === 'upload' && item.predicate({ path: filePath }))
            if (failure !== -1) {
              failures.splice(failure, 1)
              return { data: null, error: { message: 'Injected artifact upload failure' } }
            }
            artifacts.set(filePath, await contents.text())
            return { data: { path: filePath }, error: null }
          },
        }
      },
    },
  }
  return db
}

export function request(payload, route = 'qa') {
  return new Request(`https://qa.invalid/api/${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  })
}

export async function loadAiRoute(routePath, {
  db = aiDatabase(), data, text = '{"summary":"QA document output"}',
  providerError, providerResult, authError, role = 'admin', internal = false,
} = {}) {
  const calls = [], logs = []
  const filename = path.join(appRoot, 'app/api', routePath, 'route.js')
  let source = await fs.readFile(filename, 'utf8')
  const auth = async () => authError || {
    user: { id: 'qa-user' }, profile: { id: 'qa-user', organization_id: 'qa-org', role }, service: db,
  }
  const provider = async (kind, options) => {
    calls.push({ kind, options: structuredClone(options) })
    if (providerError) throw providerError
    if (providerResult) return structuredClone(providerResult)
    return { text, data: structuredClone(data), model: 'qa-native-model', usage: { input_tokens: 12, output_tokens: 16 }, id: 'qa-response' }
  }
  const injected = {
    '@supabase/supabase-js': { createClient: () => db },
    'route-auth': {
      requireUser: auth,
      requireAdmin: async () => {
        const result = await auth()
        return result.error ? result : role === 'admin' ? result : { error: 'Admin access required.', status: 403 }
      },
      isInternalCall: () => internal,
      assertResourceOrg: (orgId, profile) => profile.role === 'admin' || profile.organization_id === orgId
        ? null : { error: 'Not authorized for this resource.', status: 403 },
    },
    openai: {
      ...aiBoundary,
      createAiResponse: options => provider('text', options),
      createAiJson: options => provider('json', options),
    },
  }
  const dependencies = {}
  const imports = [...source.matchAll(/^import\s+\{([\s\S]*?)\}\s+from\s+(['"])([^'"\n]+)\2[ \t]*;?/gm)]
  for (const match of imports) {
    const specifier = match[3]
    if (injected[specifier]) dependencies[specifier] = injected[specifier]
    else if (specifier.endsWith('/route-auth')) dependencies[specifier] = injected['route-auth']
    else if (specifier.endsWith('/ai/openai') || specifier.endsWith('/ai/openai.js')) dependencies[specifier] = injected.openai
    else if (specifier.startsWith('.')) {
      const modulePath = path.resolve(path.dirname(filename), /\.[cm]?js$/.test(specifier) ? specifier : `${specifier}.js`)
      dependencies[specifier] = await import(pathToFileURL(modulePath).href)
    } else throw new Error(`Unhandled test dependency: ${specifier}`)
  }
  // Import substitution is only dependency injection. The actual route body,
  // validation branches and persistence code are executed, not pattern-matched.
  source = source.replace(/^import\s+\{([\s\S]*?)\}\s+from\s+(['"])([^'"\n]+)\2[ \t]*;?/gm,
    (_match, names, _quote, specifier) => `const { ${names.replace(/(\w+)\s+as\s+(\w+)/g, '$1: $2')} } = __dependencies[${JSON.stringify(specifier)}];`)
  source = source.replace(/^export\s+(?=(?:async\s+)?function\b|const\b|let\b)/gm, '')
  const sandbox = {
    __dependencies: dependencies, __routeExports: null,
    Response, Request, Blob, Buffer, URL, TextEncoder, TextDecoder, structuredClone,
    process: { env: { NEXT_PUBLIC_SUPABASE_URL: 'https://qa.invalid', SUPABASE_SERVICE_ROLE_KEY: 'qa-not-a-secret' } },
    console: { error: (...args) => logs.push(args), info: (...args) => logs.push(args), warn: (...args) => logs.push(args) },
    fetch: async () => { throw new Error('Unexpected direct network request in route test') },
  }
  vm.createContext(sandbox)
  new vm.Script(`'use strict';\n${source}\n__routeExports = { POST };`, { filename }).runInContext(sandbox)
  return { ...sandbox.__routeExports, db, calls, logs }
}

export { AiProviderError } from '../../lib/ai/openai.js'
