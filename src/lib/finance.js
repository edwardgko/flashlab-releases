import { supabase } from './supabaseClient.js'

// Finanzas personales (0028_finance.sql): ingresos y gastos por mes, con
// fijos que se repiten solos. Va directo a Supabase como chat.js — no pasa
// por api.js porque no hay nada que Electron tenga que hacer distinto.
// Una sola consulta trae TODO lo de la cuenta y los meses se arman del lado
// del cliente: son unos cientos de filas en años de uso, y así el historial
// no necesita una consulta por mes.

const COLUMNS_BASE = 'id, kind, description, amount, category, start_month, recurring, end_month, fortnight, sort_order, created_at'
const COLUMNS_FULL = `${COLUMNS_BASE}, done_months`
const LOCAL_DONE_KEY = 'flashlab-finance-done-months'

const FIELD_TO_COLUMN = {
  kind: 'kind',
  description: 'description',
  amount: 'amount',
  category: 'category',
  startMonth: 'start_month',
  recurring: 'recurring',
  endMonth: 'end_month',
  fortnight: 'fortnight',
  sortOrder: 'sort_order',
  doneMonths: 'done_months',
}

let doneColumnAvailable = null

function isMissingDoneColumnError(error) {
  if (!error) return false
  const code = String(error.code ?? '')
  const msg = `${error.message ?? ''} ${error.details ?? ''} ${error.hint ?? ''}`.toLowerCase()
  return code === '42703' || code === 'PGRST204' || msg.includes('done_months')
}

function readLocalDoneMap() {
  try {
    const raw = globalThis.localStorage?.getItem(LOCAL_DONE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeLocalDoneMap(map) {
  try {
    if (Object.keys(map).length === 0) {
      globalThis.localStorage?.removeItem(LOCAL_DONE_KEY)
    } else {
      globalThis.localStorage?.setItem(LOCAL_DONE_KEY, JSON.stringify(map))
    }
  } catch {}
}

function withLocalDone(entry, localMap) {
  if (!Object.hasOwn(localMap, entry.id)) return entry
  return { ...entry, doneMonths: Array.isArray(localMap[entry.id]) ? localMap[entry.id] : [] }
}

async function currentUserId() {
  const { data } = await supabase.auth.getSession()
  const id = data.session?.user?.id
  if (!id) throw new Error('No hay sesión activa')
  return id
}

const fromRow = (row) => ({
  id: row.id,
  kind: row.kind,
  description: row.description,
  // numeric de Postgres puede llegar como string según el tamaño — siempre Number
  amount: Number(row.amount),
  category: row.category ?? '',
  startMonth: row.start_month,
  recurring: row.recurring,
  endMonth: row.end_month,
  fortnight: row.fortnight ?? null,
  sortOrder: row.sort_order ?? null,
  doneMonths: Array.isArray(row.done_months) ? row.done_months : [],
  createdAt: row.created_at,
})

// solo las claves presentes — sirve igual para un insert completo que para
// un update parcial (cerrar un fijo toca nada más que endMonth)
function toRow(fields) {
  const row = {}
  for (const [key, column] of Object.entries(FIELD_TO_COLUMN)) {
    if (!(key in fields)) continue
    if (key === 'category') row[column] = fields.category || null
    else if (key === 'doneMonths') row[column] = Array.isArray(fields.doneMonths) ? fields.doneMonths : []
    else row[column] = fields[key]
  }
  return row
}

function omitDoneMonths(fields) {
  const { doneMonths: _ignored, ...rest } = fields
  return rest
}

export const supabaseFinanceStore = {
  async list() {
    const userId = await currentUserId()
    const full = await supabase
      .from('finance_entries')
      .select(COLUMNS_FULL)
      .eq('user_id', userId)
      .order('created_at', { ascending: true })
    if (full.error && isMissingDoneColumnError(full.error)) {
      doneColumnAvailable = false
      const base = await supabase
        .from('finance_entries')
        .select(COLUMNS_BASE)
        .eq('user_id', userId)
        .order('created_at', { ascending: true })
      if (base.error) throw base.error
      const localMap = readLocalDoneMap()
      return base.data.map((row) => withLocalDone(fromRow(row), localMap))
    }
    if (full.error) throw full.error
    doneColumnAvailable = true
    const entries = full.data.map(fromRow)
    const localMap = readLocalDoneMap()
    const pendingIds = Object.keys(localMap)
    if (pendingIds.length === 0) return entries
    // si había marcas guardadas en localStorage antes de correr 0031, las subimos
    const entryIds = new Set(entries.map((entry) => entry.id))
    let allSynced = true
    const synced = await Promise.all(
      entries.map(async (entry) => {
        if (!Object.hasOwn(localMap, entry.id)) return entry
        const doneMonths = Array.isArray(localMap[entry.id]) ? localMap[entry.id] : []
        const { data, error } = await supabase
          .from('finance_entries')
          .update({ done_months: doneMonths, updated_at: new Date().toISOString() })
          .eq('id', entry.id)
          .select(COLUMNS_FULL)
          .single()
        if (error) {
          allSynced = false
          return { ...entry, doneMonths }
        }
        return fromRow(data)
      })
    )
    if (allSynced) {
      writeLocalDoneMap({})
    } else {
      const nextMap = {}
      for (const id of pendingIds) {
        if (entryIds.has(id)) nextMap[id] = localMap[id]
      }
      writeLocalDoneMap(nextMap)
    }
    return synced
  },
  async create(fields) {
    const userId = await currentUserId()
    if (doneColumnAvailable !== false) {
      const full = await supabase
        .from('finance_entries')
        .insert({ ...toRow(fields), user_id: userId })
        .select(COLUMNS_FULL)
        .single()
      if (!full.error) {
        doneColumnAvailable = true
        return fromRow(full.data)
      }
      if (!isMissingDoneColumnError(full.error)) throw full.error
      doneColumnAvailable = false
    }
    const base = await supabase
      .from('finance_entries')
      .insert({ ...toRow(omitDoneMonths(fields)), user_id: userId })
      .select(COLUMNS_BASE)
      .single()
    if (base.error) throw base.error
    const created = fromRow(base.data)
    if (Array.isArray(fields.doneMonths) && fields.doneMonths.length > 0) {
      const localMap = readLocalDoneMap()
      localMap[created.id] = fields.doneMonths
      writeLocalDoneMap(localMap)
      return { ...created, doneMonths: fields.doneMonths }
    }
    return created
  },
  async update(id, fields) {
    if (doneColumnAvailable !== false) {
      const full = await supabase
        .from('finance_entries')
        .update({ ...toRow(fields), updated_at: new Date().toISOString() })
        .eq('id', id)
        .select(COLUMNS_FULL)
        .single()
      if (!full.error) {
        doneColumnAvailable = true
        return fromRow(full.data)
      }
      if (!isMissingDoneColumnError(full.error)) throw full.error
      doneColumnAvailable = false
    }
    const localMap = readLocalDoneMap()
    if ('doneMonths' in fields) {
      localMap[id] = Array.isArray(fields.doneMonths) ? fields.doneMonths : []
      writeLocalDoneMap(localMap)
    }
    const base = await supabase
      .from('finance_entries')
      .update({ ...toRow(omitDoneMonths(fields)), updated_at: new Date().toISOString() })
      .eq('id', id)
      .select(COLUMNS_BASE)
      .single()
    if (base.error) throw base.error
    return withLocalDone(fromRow(base.data), localMap)
  },
  async remove(id) {
    const { error } = await supabase.from('finance_entries').delete().eq('id', id)
    if (error) throw error
    const localMap = readLocalDoneMap()
    if (Object.hasOwn(localMap, id)) {
      delete localMap[id]
      writeLocalDoneMap(localMap)
    }
  },
}

// --- meses ('YYYY-MM', comparables como string) ---

export function monthKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

export function addMonths(key, delta) {
  const [year, month] = key.split('-').map(Number)
  return monthKey(new Date(year, month - 1 + delta, 1))
}

export function monthLabel(key, { short = false } = {}) {
  const [year, month] = key.split('-').map(Number)
  const label = new Date(year, month - 1, 1).toLocaleDateString('es-AR', {
    month: short ? 'short' : 'long',
    year: 'numeric',
  })
  return label.charAt(0).toUpperCase() + label.slice(1)
}

export function appliesToMonth(entry, key) {
  if (!entry.recurring) return entry.startMonth === key
  return entry.startMonth <= key && (!entry.endMonth || key <= entry.endMonth)
}

// --- quincenas (0029_finance_fortnight.sql) ---
// fortnight 1 = días 1 a 15, 2 = del 16 a fin de mes, null = mes completo
// (no cae en una quincena en particular). Lo cargado antes de que existiera
// la columna también quedó en null, y "mes completo" es justo lo que era.
// En los totales y las secciones, null es el período 0.

export const PERIODS = [
  { id: 1, fortnight: 1, label: '1ª quincena', range: 'días 1 al 15', option: '1ª (1–15)' },
  { id: 2, fortnight: 2, label: '2ª quincena', range: 'del 16 a fin de mes', option: '2ª (16–fin)' },
  { id: 0, fortnight: null, label: 'Mes completo', range: 'sin quincena fija', option: 'Mes completo' },
]

export function periodOf(entry) {
  return entry.fortnight === 1 || entry.fortnight === 2 ? entry.fortnight : 0
}

// para un movimiento nuevo: la quincena en curso si se está mirando el mes
// actual, la primera si no
export function defaultFortnight(viewMonth) {
  return viewMonth === monthKey() && new Date().getDate() > 15 ? 2 : 1
}

export function monthTotals(entries, key) {
  let income = 0
  let fixedExpense = 0
  let variableExpense = 0
  // por período (ver PERIODS): 1 y 2 = quincenas, 0 = mes completo
  const buckets = { 0: { income: 0, expense: 0, count: 0 }, 1: { income: 0, expense: 0, count: 0 }, 2: { income: 0, expense: 0, count: 0 } }
  for (const entry of entries) {
    if (!appliesToMonth(entry, key)) continue
    const bucket = buckets[periodOf(entry)]
    bucket.count += 1
    if (entry.kind === 'income') {
      income += entry.amount
      bucket.income += entry.amount
      continue
    }
    bucket.expense += entry.amount
    if (entry.recurring) fixedExpense += entry.amount
    else variableExpense += entry.amount
  }
  const expense = fixedExpense + variableExpense
  // redondeo a centavos: sumar decimales en float deja colas tipo 0.30000000000000004
  const round = (n) => Math.round(n * 100) / 100
  const periods = {}
  for (const [id, bucket] of Object.entries(buckets)) {
    periods[id] = {
      income: round(bucket.income),
      expense: round(bucket.expense),
      balance: round(bucket.income - bucket.expense),
      count: bucket.count,
    }
  }
  return {
    income: round(income),
    expense: round(expense),
    fixedExpense: round(fixedExpense),
    variableExpense: round(variableExpense),
    balance: round(income - expense),
    periods,
  }
}

// --- montos ---

// sin decimales si es redondo, con los dos centavos si no ("$1.500" y
// "$1.500,50", nunca "$1.500,5")
const wholeFormat = new Intl.NumberFormat('es-AR', { maximumFractionDigits: 0 })
const centsFormat = new Intl.NumberFormat('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

export function formatPlain(amount) {
  return (Number.isInteger(amount) ? wholeFormat : centsFormat).format(amount)
}

export function formatMoney(amount) {
  return `${amount < 0 ? '-' : ''}$${formatPlain(Math.abs(amount))}`
}

// acepta lo que se tipea a mano en cualquiera de las dos costumbres:
// "1500", "1.500", "1.500,50", "1500,5", "1500.50", "1,500,000"
export function parseAmount(text) {
  let s = String(text ?? '').replace(/[\s$]/g, '')
  if (!s) return NaN
  const commas = (s.match(/,/g) || []).length
  const dots = (s.match(/\./g) || []).length
  if (commas > 1) s = s.replace(/,/g, '')
  else if (commas === 1) s = s.replace(/\./g, '').replace(',', '.')
  else if (dots > 1 || /\.\d{3}$/.test(s)) s = s.replace(/\./g, '')
  if (!/^\d+(\.\d+)?$/.test(s)) return NaN
  return Math.round(Number(s) * 100) / 100
}

// --- guardar / borrar respetando el pasado ---
// Un fijo editado o borrado desde un mes POSTERIOR al que empezó no puede
// tocar los meses anteriores (el sueldo de marzo no cambia porque en
// octubre hubo aumento): se cierra la fila vieja en el mes anterior y, si
// hace falta, se abre una nueva desde el mes que se está mirando.
// Devuelven { upserted, removedIds } para actualizar el estado local sin
// volver a traer todo.

// --- cumplido por mes (0031_finance_done_months.sql) ---

export function isEntryDone(entry, month) {
  return Array.isArray(entry?.doneMonths) && entry.doneMonths.includes(month)
}

export function toggleDoneMonths(entry, month, done) {
  const current = Array.isArray(entry?.doneMonths) ? entry.doneMonths : []
  if (done) return current.includes(month) ? current : [...current, month]
  return current.filter((m) => m !== month)
}

const SAME_KEYS = ['kind', 'description', 'amount', 'category', 'recurring', 'endMonth', 'fortnight']

export async function saveEntry(store, original, draft, viewMonth) {
  const fields = {
    kind: draft.kind,
    description: draft.description.trim(),
    amount: draft.amount,
    category: draft.category.trim(),
    recurring: draft.recurring,
    endMonth: draft.recurring ? draft.endMonth || null : null,
    fortnight: draft.fortnight ?? null,
  }
  if (!original) {
    // al final de la lista (mismo número que usa el default de la columna)
    return { upserted: [await store.create({ ...fields, startMonth: viewMonth, sortOrder: Date.now() / 1000 })], removedIds: [] }
  }
  if (!(original.recurring && viewMonth > original.startMonth)) {
    return { upserted: [await store.update(original.id, fields)], removedIds: [] }
  }
  if (SAME_KEYS.every((key) => (original[key] ?? null) === (fields[key] ?? null))) {
    return { upserted: [], removedIds: [] }
  }
  const prevDone = Array.isArray(original.doneMonths) ? original.doneMonths : []
  const closedDone = prevDone.filter((m) => m < viewMonth)
  const openedDone = prevDone.filter((m) => m >= viewMonth)
  const closedPatch = { endMonth: addMonths(viewMonth, -1) }
  if (closedDone.length !== prevDone.length) closedPatch.doneMonths = closedDone
  const closed = await store.update(original.id, closedPatch)
  // hereda el lugar en la lista: para quien mira, sigue siendo la misma fila
  const openedFields = { ...fields, startMonth: viewMonth, sortOrder: original.sortOrder ?? Date.now() / 1000 }
  if (openedDone.length > 0) openedFields.doneMonths = openedDone
  const opened = await store.create(openedFields)
  return { upserted: [closed, opened], removedIds: [] }
}

export async function removeEntry(store, entry, viewMonth) {
  if (entry.recurring && viewMonth > entry.startMonth) {
    return { upserted: [await store.update(entry.id, { endMonth: addMonths(viewMonth, -1) })], removedIds: [] }
  }
  await store.remove(entry.id)
  return { upserted: [], removedIds: [entry.id] }
}

// --- orden manual (0030_finance_sort_order.sql) ---

export function compareOrder(a, b) {
  const pa = a.sortOrder ?? Infinity
  const pb = b.sortOrder ?? Infinity
  if (pa !== pb) return pa < pb ? -1 : 1
  return String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''))
}

// qué sortOrder cambiar para mover `entryId` a `toIndex` dentro de `list`
// (ya ordenada). Normalmente UNA sola fila: el punto medio entre sus nuevas
// vecinas, así el orden del resto no cambia en ningún otro mes. Si entre las
// vecinas ya no entra un número (muchos movimientos al mismo hueco), se
// renumera la lista entera.
export function reorderUpdates(list, entryId, toIndex) {
  const from = list.findIndex((entry) => entry.id === entryId)
  if (from === -1 || from === toIndex) return []
  const next = [...list]
  const [moved] = next.splice(from, 1)
  next.splice(toIndex, 0, moved)
  const before = next[toIndex - 1]?.sortOrder ?? null
  const after = next[toIndex + 1]?.sortOrder ?? null
  let position = 0
  if (before !== null && after !== null) position = (before + after) / 2
  else if (before !== null) position = before + 1
  else if (after !== null) position = after - 1
  const fits = (before === null || position > before) && (after === null || position < after)
  if (fits) return [{ id: moved.id, sortOrder: position }]
  const base = Math.min(...next.map((entry) => entry.sortOrder ?? 0))
  return next.map((entry, i) => ({ id: entry.id, sortOrder: base + i }))
}

export const DEFAULT_CATEGORIES = {
  income: ['Sueldo', 'Extra', 'Ventas', 'Otros'],
  expense: [
    'Vivienda',
    'Servicios',
    'Comida',
    'Transporte',
    'Salud',
    'Educación',
    'Deudas',
    'Suscripciones',
    'Entretenimiento',
    'Ahorro',
    'Otros',
  ],
}
