import * as XLSX from 'xlsx'
import { createHash } from 'crypto'
import { toMinor } from '@/lib/money'
import type { ParsedRow } from './types'

const HEADER_CONTO = [ 'Data Contabile', 'Data Valuta', 'Addebiti (euro)', 'Accrediti (euro)', 'Descrizione operazioni']
const HEADER_LIBRETTO = [ 'Data Valuta', 'Data Contabile', 'Descrizione', 'Importo (euro)']

// Excel epoch (con il bug del 1900 bisestile)
const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30)

// Data cella → YYYY-MM-DD, oppure null. L'export Bancoposta usa seriali Excel;
// per sicurezza accetta anche stringhe gg/mm/aaaa.
function toISO(v: unknown): string | null {
  if (typeof v === 'number' && v > 40_000) {
    return new Date(EXCEL_EPOCH_MS + Math.round(v) * 86_400_000).toISOString().slice(0, 10)
  }
  const m = String(v ?? '').trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/)
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null
}

// Cella importo → stringa decimale positiva con punto ('' se vuota).
// Accetta numeri JS oppure stringhe in formato italiano ("1.234,56").
function cellAmount(v: unknown): string {
  if (typeof v === 'number') return Math.abs(v).toString()
  const s = String(v ?? '').replace(/[€\s]/g, '').replace(/^[+-]/, '')
  if (!s) return ''
  return s.includes(',') ? s.replace(/\./g, '').replace(',', '.') : s
}

function parseConto(all: unknown[][]): ParsedRow[] | null {
  const headerIdx = all.findIndex(
    (r) => Array.isArray(r) && HEADER_CONTO.every((h, i) => String(r[i]).trim() === h)
  )

  if (headerIdx === -1) {
    return null
  }

  const dataRows = (all.slice(headerIdx + 1) as unknown[][]).filter(
    (r) => toISO(r[0]) !== null,
  )

  const occurrences: Record<string, number> = {}

  return dataRows.map((r) => {
    const [bookDateRaw, valueDateRaw, addebiti, accrediti, description] = r

    const out = cellAmount(addebiti)
    const inc = cellAmount(accrediti)
    if (!out && !inc) {
      throw new Error(`Riga Bancoposta senza importo: "${String(description)}"`)
    }
    
    const currency = 'EUR'
    const amountMinor = out ? -toMinor(out, currency) : toMinor(inc, currency)

    const bookDate  = String(bookDateRaw).trim()
    const valueDate = String(valueDateRaw).trim()
    const desc      = String(description ?? '').replace(/\s+/g, ' ').trim()

    const rawKey = [bookDate, valueDate, String(addebiti), String(accrediti), desc].join('|')
    const baseHash = createHash('sha256').update(rawKey).digest('hex')
    const occ = occurrences[baseHash] ?? 0
    occurrences[baseHash] = occ + 1
    const dedupHash =
      occ === 0 ? baseHash : createHash('sha256').update(`${rawKey}|${occ}`).digest('hex')

    return {
      bookedDate:      toISO(bookDateRaw)!,
      valueDate:       toISO(valueDateRaw),
      amountMinor,
      currency,
      descriptionRaw:  desc,
      counterpartyRaw: '',
      intesaCategory:  '', // Bancoposta non fornisce una categoria propria
      dedupHash,
    }
  })
}

function parseLibretto(all: unknown[][]): ParsedRow[] | null {
  const headerIdx = all.findIndex(
    (r) => Array.isArray(r) && HEADER_LIBRETTO.every((h, i) => String(r[i]).trim() === h),
  )

  if (headerIdx === -1) {
    return null
  }

  const dataRows = (all.slice(headerIdx + 1) as unknown[][]).filter(
    (r) => toISO(r[1]) !== null,
  )

  const occurrences: Record<string, number> = {}

  return dataRows.map((r) => {
    const [valueDateRaw, bookDateRaw, description, importo] = r

    const abs = cellAmount(importo)
    if (!abs) {
      throw new Error(`Riga libretto senza importo: "${String(description)}"`)
    }
    const negative = typeof importo === 'number' ? importo < 0 : String(importo).trim().startsWith('-')
    const currency = 'EUR'
    const amountMinor = (negative ? -1 : 1) * toMinor(abs, currency)

    const desc = String(description ?? '').replace(/\s+/g, ' ').trim()

    const rawKey = ['libretto', String(valueDateRaw), String(bookDateRaw), desc, String(importo)].join('|')
    const baseHash = createHash('sha256').update(rawKey).digest('hex')
    const occ = occurrences[baseHash] ?? 0
    occurrences[baseHash] = occ + 1
    const dedupHash =
      occ === 0 ? baseHash : createHash('sha256').update(`${rawKey}|${occ}`).digest('hex')

    return {
      bookedDate:      toISO(bookDateRaw)!,
      valueDate:       toISO(valueDateRaw),
      amountMinor,
      currency,
      descriptionRaw:  desc,
      counterpartyRaw: '',
      intesaCategory:  '', // Bancoposta non fornisce una categoria propria
      dedupHash,
    }
  })
}

export function parsePosteXlsx(buffer: Buffer): ParsedRow[] {
  const wb = XLSX.read(buffer, { type: 'buffer' })
  const ws = wb.Sheets[wb.SheetNames[0]]
  const all = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: '' })

  let parsed = parseConto(all)
  if (parsed) { 
    return parsed 
  } else {
    parsed = parseLibretto(all)
    if (parsed) {
      return parsed
    }
  }

  throw new Error('Formato Bancoposta non riconosciuto: intestazione non trovata.')
}