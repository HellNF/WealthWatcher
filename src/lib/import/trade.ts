// src/lib/import/trade.ts — Parser per l'export CSV di Trade Republic.
//
// Header atteso (virgolettato, separatore virgola):
//   datetime,date,account_type,category,type,asset_class,name,symbol,shares,price,
//   amount,fee,tax,currency,original_amount,original_currency,fx_rate,description,
//   transaction_id,counterparty_name,counterparty_iban,payment_reference,mcc_code
// - amount, fee, tax: firmati, punto decimale; fee/tax negativi = costo.
//   Effetto sul conto = amount + fee + tax (es. BUY -4999 + fee -1 = -5000;
//   bollo: amount 0, tax -2,90).
// - transaction_id univoco → usato direttamente come chiave di dedup.
import { createHash } from 'crypto'
import { toMinor } from '@/lib/money'
import type { ParsedRow } from './types'

// Parsing CSV minimale con campi tra virgolette (gestisce anche "" come escape).
function parseLine(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let inQ = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === '"') {
      if (inQ && line[i + 1] === '"') { cur += '"'; i++ }
      else inQ = !inQ
    } else if (c === ',' && !inQ) { out.push(cur); cur = '' }
    else cur += c
  }
  out.push(cur)
  return out
}

const REQUIRED = ['date', 'type', 'amount', 'fee', 'tax', 'currency', 'description', 'transaction_id'] as const

export function parseTradeCsv(buffer: Buffer): ParsedRow[] {
  const lines = buffer.toString('utf-8').replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim())
  if (lines.length < 2) throw new Error('File Trade Republic vuoto o non valido.')

  const header = parseLine(lines[0]).map((h) => h.trim())
  const col = (name: string) => header.indexOf(name)
  if (REQUIRED.some((h) => col(h) === -1)) {
    throw new Error(
      'Formato Trade Republic non riconosciuto: colonne attese non trovate.',
    )
  }

  const C = {
    datetime:     col('datetime'),
    date:         col('date'),
    type:         col('type'),
    amount:       col('amount'),
    fee:          col('fee'),
    tax:          col('tax'),
    currency:     col('currency'),
    description:  col('description'),
    txId:         col('transaction_id'),
    counterparty: col('counterparty_name'),
  }

  const rows: ParsedRow[] = []

  for (let i = 1; i < lines.length; i++) {
    const f = parseLine(lines[i])
    const get = (idx: number) => (idx >= 0 ? (f[idx] ?? '').trim() : '')

    const date = get(C.date) || get(C.datetime).slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue

    const currency = (get(C.currency) || 'EUR').toUpperCase()
    const amountMinor =
      [get(C.amount), get(C.fee), get(C.tax)]
        .filter(Boolean)
        .reduce((sum, v) => sum + toMinor(v, currency), 0)

    // Movimenti senza effetto di cassa (es. bollo a zero) non servono.
    if (amountMinor === 0) continue

    const type        = get(C.type)
    const description = get(C.description)
    const counterparty = get(C.counterparty)

    const txId = get(C.txId)
    const dedupHash = createHash('sha256')
      .update(txId ? `trade_republic|${txId}` : `trade_republic|${lines[i]}`)
      .digest('hex')

    rows.push({
      bookedDate:      date,
      valueDate:       date,
      amountMinor,
      currency,
      descriptionRaw:  description || type,
      counterpartyRaw: counterparty,
      intesaCategory:  '',
      dedupHash,
    })
  }

  if (rows.length === 0) {
    throw new Error('Nessun movimento trovato nel file Trade Republic.')
  }

  return rows
}
