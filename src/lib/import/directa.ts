// src/lib/import/directa.ts — Parser per l'export "Movimenti.csv" di Directa SIM.
//
// Formato osservato:
//   Righe 0–8: preambolo ("Conto : …", "Data estrazione : …", "Dal : …", …).
//   Riga header: Data operazione;Data valuta;Tipo operazione;Ticker;Isin;Protocollo;
//                Descrizione;Quantità;Importo euro;Importo Divisa;Divisa;Riferimento ordine
//   Separatore ";", date gg-mm-aaaa, importi in formato italiano ("-27,9", "3530").
//   "Importo euro" è già firmato (negativo = uscita di cassa).
//   Protocollo / Riferimento ordine non sempre presenti → dedup via hash dei campi
//   grezzi + indice occorrenza in-file (SPEC §5.1).
import { createHash } from 'crypto'
import { toMinor } from '@/lib/money'
import type { ParsedRow } from './types'

function toISO(ddmmyyyy: string): string | null {
  const m = ddmmyyyy.trim().match(/^(\d{2})-(\d{2})-(\d{4})$/)
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null
}

// "1.234,56" → "1234.56"
function normalizeAmount(raw: string): string {
  const s = raw.trim().replace(/\s/g, '')
  return s.includes(',') ? s.replace(/\./g, '').replace(',', '.') : s
}

function decode(buffer: Buffer): string {
  const utf8 = buffer.toString('utf-8')
  // Fallback a latin1 se l'export non è UTF-8 (caratteri accentati corrotti).
  return (utf8.includes('�') ? buffer.toString('latin1') : utf8).replace(/^﻿/, '')
}

export function parseDirectaCsv(buffer: Buffer): ParsedRow[] {
  const lines = decode(buffer).split(/\r?\n/)

  const headerIdx = lines.findIndex((l) => /^data operazione;data valuta;tipo operazione/i.test(l.trim()))
  if (headerIdx === -1) {
    throw new Error(
      'Formato Directa non riconosciuto: intestazione non trovata.',
    )
  }

  const header = lines[headerIdx].split(';').map((h) => h.trim().toLowerCase())
  const col = (name: string) => header.indexOf(name)
  const C = {
    opDate:    col('data operazione'),
    valueDate: col('data valuta'),
    type:      col('tipo operazione'),
    ticker:    col('ticker'),
    isin:      col('isin'),
    desc:      col('descrizione'),
    qty:       header.findIndex((h) => h.startsWith('quantit')),
    amountEur: col('importo euro'),
  }
  if (C.opDate === -1 || C.amountEur === -1 || C.type === -1) {
    throw new Error('Formato Directa non riconosciuto: colonne obbligatorie mancanti.')
  }

  const occurrences: Record<string, number> = {}
  const rows: ParsedRow[] = []

  for (const line of lines.slice(headerIdx + 1)) {
    const f = line.split(';').map((v) => v.trim())
    const get = (i: number) => (i >= 0 ? f[i] ?? '' : '')

    const bookedDate = toISO(get(C.opDate))
    if (!bookedDate) continue

    const amountRaw = get(C.amountEur)
    if (!amountRaw) continue
    const amountMinor = toMinor(normalizeAmount(amountRaw), 'EUR')
    if (amountMinor === 0) continue

    const type   = get(C.type)
    const desc   = get(C.desc)
    const ticker = get(C.ticker)
    const qty    = get(C.qty)

    // Es. "Acquisto 5 SWDA – ISHARES CORE MSCI WORLD UCITS", "Conferimento con bonifico"
    const security = [ticker, desc].filter(Boolean).join(' – ')
    const descriptionRaw = security
      ? `${type}${qty && qty !== '0' ? ` ${qty}` : ''} ${security}`
      : type

    const rawKey = ['directa', ...f.slice(0, header.length)].join('|')
    const baseHash = createHash('sha256').update(rawKey).digest('hex')
    const occ = occurrences[baseHash] ?? 0
    occurrences[baseHash] = occ + 1
    const dedupHash =
      occ === 0 ? baseHash : createHash('sha256').update(`${rawKey}|${occ}`).digest('hex')

    rows.push({
      bookedDate,
      valueDate:       toISO(get(C.valueDate)),
      amountMinor,
      currency:        'EUR',
      descriptionRaw,
      counterpartyRaw: '',
      intesaCategory:  '',
      dedupHash,
    })
  }

  if (rows.length === 0) {
    throw new Error('Nessun movimento trovato nel file Directa.')
  }

  return rows
}
