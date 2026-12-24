'use server'
import { z } from 'zod'
import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { requireUser } from '@/lib/dal'
import { getPortfolioForUser, updatePortfolio, deletePortfolio } from '@/lib/portfolios'
import { backfillPortfolioHistory, type BackfillResult } from '@/lib/prices/backfill'
import { getOrCreateInstrument, updateInstrumentKidFields, getInstrument } from '@/lib/instruments'
import { insertTxn, deleteTxn, updateTxn, listTxns } from '@/lib/investmentTxns'
import { refreshPortfolioPrices } from '@/lib/prices'
import { setManualPrice } from '@/lib/prices/manual'
import { lookupIsin, type IsinResult } from '@/lib/isin'
import { getInstrumentDetails, getHistoricalPrices, type InstrumentDetails, type PricePoint } from '@/lib/prices/yahoo'
import { searchCoins, type CoinSearchResult } from '@/lib/prices/coingecko'
import { getCryptoHistoryWithSource } from '@/lib/prices'
import { getInstrumentBySymbol } from '@/lib/instruments'
import { setCryptoHolding, removeCryptoHolding } from '@/lib/investmentTxns'
import { toMinor } from '@/lib/money'
import { getOpenAiKey } from '@/lib/userSettings'
import { extractKidText, extractKidData, type KidExtraction } from '@/lib/kid/extract'
import { refreshNetWorth } from '@/lib/valuation'
import { assertUploadOk, UploadValidationError, KID_PDF_UPLOAD } from '@/lib/uploads'
import { sqlite } from '@/db'

export type ActionState = { error?: string } | undefined

const CLUSTER_VALUES = ['etf', 'bond', 'stock', 'crypto', 'other'] as const
const SOURCE_VALUES  = ['yahoo', 'coingecko', 'alphavantage', 'manual'] as const

const txnSchema = z.object({
  type:            z.enum(['buy', 'sell', 'dividend', 'fee']),
  trade_date:      z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data non valida (YYYY-MM-DD)'),
  symbol:          z.string().trim().min(1).toUpperCase(),
  instrument_name: z.string().trim().min(1, 'Nome strumento obbligatorio').max(200),
  cluster:         z.enum(CLUSTER_VALUES),
  currency:        z.string().trim().length(3).toUpperCase(),
  price_source:    z.enum(SOURCE_VALUES).default('yahoo'),
  isin:            z.string().trim().optional(),
  ter:             z.string().trim().transform((v) => v.replace(',', '.')).optional(),
  // Percentage of White List government bonds (0–100). Drives the synthetic tax rate.
  // Visible only for 'bond' and 'etf' clusters; defaults to '0' for everything else.
  whitelist_percentage: z.string().trim()
    .transform((v) => v.replace(',', '.') || '0')
    .refine((v) => {
      const n = parseFloat(v)
      return !isNaN(n) && n >= 0 && n <= 100
    }, 'Deve essere un valore tra 0 e 100')
    .optional(),
  // buy/sell — normalize Italian comma decimal separator at parse time
  quantity:        z.string().trim().transform((v) => v.replace(',', '.')).optional(),
  unit_price:      z.string().trim().transform((v) => v.replace(',', '.')).optional(),
  fee:             z.string().trim().transform((v) => v.replace(',', '.')).optional(),
  // dividend/fee
  amount:          z.string().trim().transform((v) => v.replace(',', '.')).optional(),
  note:            z.string().trim().optional(),
})

export async function addTxnAction(
  portfolioId: number,
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const user = await requireUser()

  const raw = {
    type:                 formData.get('type'),
    trade_date:           formData.get('trade_date'),
    symbol:               formData.get('symbol'),
    instrument_name:      formData.get('instrument_name'),
    cluster:              formData.get('cluster'),
    currency:             formData.get('currency'),
    price_source:         formData.get('price_source') || 'yahoo',
    isin:                 formData.get('isin') || undefined,
    ter:                  formData.get('ter') || undefined,
    whitelist_percentage: formData.get('whitelist_percentage') || undefined,
    quantity:             formData.get('quantity') || undefined,
    unit_price:           formData.get('unit_price') || undefined,
    fee:                  formData.get('fee') || undefined,
    amount:               formData.get('amount') || undefined,
    note:                 formData.get('note') || undefined,
  }

  const parsed = txnSchema.safeParse(raw)
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Dati non validi' }
  }

  const d = parsed.data

  try {
    // Upsert the instrument (creates it if new, returns existing if symbol known)
    const instrument = getOrCreateInstrument({
      symbol:               d.symbol,
      name:                 d.instrument_name,
      cluster:              d.cluster,
      currency:             d.currency,
      price_source:         d.price_source,
      isin:                 d.isin  ?? null,
      ter:                  d.ter   ?? null,
      whitelist_percentage: d.whitelist_percentage ?? '0',
    })

    // Convert fee string to minor units
    const fee_minor = d.fee ? toMinor(d.fee, d.currency) : 0
    // Convert dividend/standalone-fee amount to minor units
    const amount_minor = d.amount ? toMinor(d.amount, d.currency) : null

    await insertTxn(user.id, portfolioId, {
      instrument_id: instrument.id,
      type:          d.type,
      trade_date:    d.trade_date,
      quantity:      d.quantity ?? null,
      unit_price:    d.unit_price ?? null,
      fee_minor,
      amount_minor,
      currency:      d.currency,
      note:          d.note ?? null,
    })

    // Manual-price instruments have no provider: the trade price becomes the
    // current valuation, unless a more recent price is already stored.
    if (instrument.price_source === 'manual' && (d.type === 'buy' || d.type === 'sell') && d.unit_price) {
      setManualPrice(instrument.id, d.unit_price, dateToEpoch(d.trade_date), { onlyIfNewer: true })
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Errore durante il salvataggio' }
  }

  // Ricalcola snapshot così la dashboard riflette subito il nuovo patrimonio.
  await refreshNetWorth(user.id)
  revalidatePath('/dashboard')
  revalidatePath(`/dashboard/portfolios/${portfolioId}`)
  return undefined
}

function dateToEpoch(isoDate: string): number {
  return Math.floor(Date.parse(`${isoDate}T00:00:00Z`) / 1000)
}

const manualPriceSchema = z.object({
  price: z.string().trim().transform((v) => v.replace(',', '.'))
    .refine((v) => Number.isFinite(Number(v)) && Number(v) > 0, 'Prezzo non valido'),
  date:  z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data non valida (YYYY-MM-DD)'),
})

// Set the current price of a manual-price instrument held in this portfolio.
export async function setManualPriceAction(
  portfolioId:  number,
  instrumentId: number,
  _prev:        ActionState,
  formData:     FormData,
): Promise<ActionState> {
  const user = await requireUser()
  const parsed = manualPriceSchema.safeParse({ price: formData.get('price'), date: formData.get('date') })
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Dati non validi' }

  // Ownership: the instrument must appear in the user's transactions for this portfolio.
  if (!listTxns(user.id, portfolioId).some((t) => t.instrument_id === instrumentId)) {
    return { error: 'Strumento non trovato nel portafoglio' }
  }
  const instrument = getInstrument(instrumentId)
  if (!instrument || instrument.price_source !== 'manual') {
    return { error: 'Il prezzo si può impostare solo per gli strumenti a prezzo manuale' }
  }
  const { price, date } = parsed.data
  const today = new Date().toISOString().slice(0, 10)
  if (date > today) return { error: 'La data non può essere nel futuro' }
  // Today's price is stamped "now" so it isn't flagged as older than 24 hours.
  const asOf = date === today ? Math.floor(Date.now() / 1000) : dateToEpoch(date)

  try {
    setManualPrice(instrumentId, price, asOf)
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Errore durante il salvataggio' }
  }

  await refreshNetWorth(user.id)
  revalidatePath('/dashboard')
  revalidatePath(`/dashboard/portfolios/${portfolioId}`)
  return undefined
}

export async function deleteTxnAction(
  portfolioId: number,
  txnId: number,
): Promise<void> {
  const user = await requireUser()
  deleteTxn(user.id, txnId)
  await refreshNetWorth(user.id)
  revalidatePath('/dashboard')
  revalidatePath(`/dashboard/portfolios/${portfolioId}`)
}

const updateTxnSchema = z.object({
  type:       z.enum(['buy', 'sell', 'dividend', 'fee']),
  trade_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data non valida (YYYY-MM-DD)'),
  quantity:   z.string().trim().transform((v) => v.replace(',', '.')).optional(),
  unit_price: z.string().trim().transform((v) => v.replace(',', '.')).optional(),
  fee:        z.string().trim().transform((v) => v.replace(',', '.')).optional(),
  amount:     z.string().trim().transform((v) => v.replace(',', '.')).optional(),
  note:       z.string().trim().optional(),
})

export async function updateTxnAction(
  portfolioId: number,
  txnId:       number,
  _prev:       ActionState,
  formData:    FormData,
): Promise<ActionState> {
  const user     = await requireUser()
  const currency = String(formData.get('currency') || 'EUR')

  const raw = {
    type:       formData.get('type'),
    trade_date: formData.get('trade_date'),
    quantity:   formData.get('quantity')   || undefined,
    unit_price: formData.get('unit_price') || undefined,
    fee:        formData.get('fee')        || undefined,
    amount:     formData.get('amount')     || undefined,
    note:       formData.get('note')       || undefined,
  }

  const parsed = updateTxnSchema.safeParse(raw)
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Dati non validi' }

  const d = parsed.data

  try {
    updateTxn(user.id, txnId, {
      type:         d.type,
      trade_date:   d.trade_date,
      quantity:     d.quantity   || null,
      unit_price:   d.unit_price || null,
      fee_minor:    d.fee    ? toMinor(d.fee,    currency) : 0,
      amount_minor: d.amount ? toMinor(d.amount, currency) : null,
      note:         d.note   || null,
    })
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Errore durante il salvataggio' }
  }

  await refreshNetWorth(user.id)
  revalidatePath('/dashboard')
  revalidatePath(`/dashboard/portfolios/${portfolioId}`)
  return undefined
}

// ── Gestione portafoglio (rinomina, elimina) ──────────────────────────────────

export async function renamePortfolioAction(
  portfolioId: number,
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const user = await requireUser()
  const name = String(formData.get('name') ?? '').trim()
  if (!name) return { error: 'Nome obbligatorio' }
  if (name.length > 100) return { error: 'Nome troppo lungo' }

  const ok = updatePortfolio(user.id, portfolioId, { name })
  if (!ok) return { error: 'Portafoglio non trovato' }

  revalidatePath(`/dashboard/portfolios/${portfolioId}`)
  return undefined
}

// Elimina il portafoglio e a cascata le sue operazioni. Torna all'istituzione.
export async function deletePortfolioAction(portfolioId: number): Promise<void> {
  const user = await requireUser()
  const portfolio = getPortfolioForUser(user.id, portfolioId)
  const institutionId = portfolio?.institution_id

  deletePortfolio(user.id, portfolioId)

  if (institutionId) {
    revalidatePath(`/dashboard/institutions/${institutionId}`)
    redirect(`/dashboard/institutions/${institutionId}`)
  }
  redirect('/dashboard')
}

export async function lookupIsinAction(isin: string): Promise<IsinResult[]> {
  await requireUser()
  return lookupIsin(isin)
}

export async function fetchInstrumentDetailsAction(symbol: string): Promise<InstrumentDetails> {
  await requireUser()
  return getInstrumentDetails(symbol)
}

export async function refreshPricesAction(portfolioId: number): Promise<void> {
  const user = await requireUser()
  const portfolio = getPortfolioForUser(user.id, portfolioId)
  if (!portfolio) return
  await refreshPortfolioPrices(user.id, portfolioId)
  revalidatePath(`/dashboard/portfolios/${portfolioId}`)
}

const VALID_PERIODS = ['1m', '3m', '6m', '1y', '5y'] as const
type Period = typeof VALID_PERIODS[number]
const SOURCE_LABELS: Record<string, string> = {
  coingecko: 'CoinGecko', coinmarketcap: 'CoinMarketCap', yahoo: 'Yahoo Finance',
}

export async function fetchHistoryAction(symbol: string, period: string): Promise<{ points: PricePoint[]; source: string | null; currency: string | null }> {
  await requireUser()
  const empty = { points: [], source: null, currency: null }
  if (!VALID_PERIODS.includes(period as Period)) return empty
  const instr = getInstrumentBySymbol(symbol)
  if (!instr) return empty
  if (instr.price_source === 'coingecko') {
    const coinId = (instr.provider_symbol ?? symbol).toLowerCase()
    const refPrice = instr.last_price ? Number(instr.last_price) : null
    const result = await getCryptoHistoryWithSource(coinId, symbol, period as Period, refPrice)
    if (result.currency !== instr.currency || result.points.length === 0) return empty
    return { ...result, source: SOURCE_LABELS[result.source] ?? result.source }
  }
  const points = await getHistoricalPrices(symbol, period as Period, instr.currency)
  return { points, source: points.length ? 'Yahoo Finance' : null, currency: instr.currency }
}

export async function backfillHistoryAction(
  portfolioId: number,
): Promise<{ results: BackfillResult[] } | { error: string }> {
  const user = await requireUser()
  const portfolio = getPortfolioForUser(user.id, portfolioId)
  if (!portfolio) return { error: 'Portafoglio non trovato' }
  try {
    const results = await backfillPortfolioHistory(user.id, portfolioId)
    revalidatePath(`/dashboard/portfolios/${portfolioId}`)
    return { results }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Errore durante il backfill' }
  }
}

// ── Crypto holdings (modalità portfolio = 'holdings') ────────────────────────

export async function searchCryptoAction(query: string): Promise<CoinSearchResult[]> {
  await requireUser()
  return searchCoins(query)
}

const holdingSchema = z.object({
  coin_id:     z.string().trim().min(1),                     // CoinGecko coin id
  coin_symbol: z.string().trim().min(1).toUpperCase(),
  coin_name:   z.string().trim().min(1),
  quantity:    z.string().trim().transform((v) => v.replace(',', '.')),
  avg_cost:    z.string().trim().transform((v) => v.replace(',', '.')).optional(),
})

export async function upsertCryptoHoldingAction(
  portfolioId: number,
  _prev:       ActionState,
  formData:    FormData,
): Promise<ActionState> {
  const user = await requireUser()

  const raw = {
    coin_id:     formData.get('coin_id'),
    coin_symbol: formData.get('coin_symbol'),
    coin_name:   formData.get('coin_name'),
    quantity:    formData.get('quantity'),
    avg_cost:    formData.get('avg_cost') || undefined,
  }

  const parsed = holdingSchema.safeParse(raw)
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Dati non validi' }
  }

  const d = parsed.data
  const qtyNum = parseFloat(d.quantity)
  if (isNaN(qtyNum) || qtyNum <= 0) return { error: 'Quantità deve essere maggiore di zero' }
  if (d.avg_cost !== undefined) {
    const n = parseFloat(d.avg_cost)
    if (isNaN(n) || n < 0) return { error: 'Prezzo medio non valido' }
  }

  try {
    const instrument = getOrCreateInstrument({
      symbol:          d.coin_symbol,
      name:            d.coin_name,
      cluster:         'crypto',
      currency:        'EUR',
      price_source:    'coingecko',
      provider_symbol: d.coin_id,
    })

    setCryptoHolding(user.id, portfolioId, instrument.id, d.quantity, d.avg_cost ?? undefined)
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Errore durante il salvataggio' }
  }

  // Aggiorna il prezzo dei crypto prima di scattare lo snapshot,
  // altrimenti instrument.last_price è null e il portafoglio viene escluso dal patrimonio.
  await refreshPortfolioPrices(user.id, portfolioId).catch(() => {})
  await refreshNetWorth(user.id)
  revalidatePath('/dashboard')
  revalidatePath(`/dashboard/portfolios/${portfolioId}`)
  return undefined
}

export async function removeCryptoHoldingAction(
  portfolioId:  number,
  instrumentId: number,
): Promise<void> {
  const user = await requireUser()
  removeCryptoHolding(user.id, portfolioId, instrumentId)
  await refreshNetWorth(user.id)
  revalidatePath('/dashboard')
  revalidatePath(`/dashboard/portfolios/${portfolioId}`)
}

// ── KID extraction ────────────────────────────────────────────────────────────

export type KidActionState =
  | { error: string }
  | { data: KidExtraction; model: string }
  | undefined

export async function extractKidAction(
  _prev: KidActionState,
  formData: FormData,
): Promise<KidActionState> {
  const user = await requireUser()

  const apiKey = getOpenAiKey(user.id)
  if (!apiKey) {
    return { error: 'Imposta la tua chiave OpenAI nelle Impostazioni prima di importare un KID' }
  }

  const file = formData.get('kid_pdf')
  if (!(file instanceof File) || file.size === 0) {
    return { error: 'Seleziona un file PDF' }
  }

  try {
    assertUploadOk(file, KID_PDF_UPLOAD)
  } catch (err) {
    return { error: err instanceof UploadValidationError ? err.message : 'File non valido' }
  }

  let text: string
  try {
    const buffer = Buffer.from(await file.arrayBuffer())
    text = await extractKidText(buffer)
  } catch {
    return { error: 'Impossibile leggere il PDF — verifica che il file non sia corrotto' }
  }

  const result = await extractKidData(text, apiKey)
  if (!result.ok) return { error: result.error }

  return { data: result.data, model: result.model }
}

// ── KID confirm (writes to DB) ────────────────────────────────────────────────

const confirmSchema = z.object({
  // Instrument identification — find-or-create by symbol
  symbol:         z.string().trim().min(1).toUpperCase(),
  instr_name:     z.string().trim().min(1),
  cluster:        z.enum(['etf', 'bond', 'stock', 'crypto', 'other'] as const),
  currency:       z.string().trim().length(3).toUpperCase(),
  // KID audit fields
  filename:       z.string().min(1),
  model:          z.string().min(1),
  extracted_json: z.string().min(1),
  // Reviewed/corrected KID values — empty string treated as null (clear the field)
  name:           z.string().trim().min(1).optional(),
  ter:            z.string().trim().transform(v => v.replace(',', '.') || null).nullable().optional(),
  entry_cost:     z.string().trim().transform(v => v.replace(',', '.') || null).nullable().optional(),
  exit_cost:      z.string().trim().transform(v => v.replace(',', '.') || null).nullable().optional(),
  sri:            z.preprocess(v => v === '' ? null : v, z.coerce.number().int().min(1).max(7).nullable().optional()),
})

export type ConfirmKidState = { error?: string; success?: string } | undefined

export async function confirmKidAction(
  _prev: ConfirmKidState,
  formData: FormData,
): Promise<ConfirmKidState> {
  const user = await requireUser()

  const raw: Record<string, unknown> = {}
  for (const [k, v] of formData.entries()) raw[k] = v

  const parse = confirmSchema.safeParse(raw)
  if (!parse.success) return { error: parse.error.issues[0].message }

  const { symbol, instr_name, cluster, currency, filename, model, extracted_json,
          name, ter, entry_cost, exit_cost, sri } = parse.data

  // Find or create the instrument (idempotent)
  const instr = getOrCreateInstrument({ symbol, name: instr_name, cluster, currency })

  // Update with confirmed KID fields
  updateInstrumentKidFields(instr.id, {
    ...(name       !== undefined ? { name }       : {}),
    ...(ter        !== undefined ? { ter }        : {}),
    ...(entry_cost !== undefined ? { entry_cost } : {}),
    ...(exit_cost  !== undefined ? { exit_cost }  : {}),
    ...(sri        !== undefined ? { sri }        : {}),
  })

  // Audit record
  sqlite.prepare(`
    INSERT INTO kid_documents (owner_id, instrument_id, filename, extracted_json, status, model)
    VALUES (?, ?, ?, ?, 'confirmed', ?)
  `).run(user.id, instr.id, filename, extracted_json, model)

  revalidatePath('/dashboard/portfolios/[id]', 'page')
  return { success: 'Dati KID salvati correttamente' }
}
