// src/lib/import/registry.ts — Mappa parser-id → funzione di parsing.
import type { BankParser } from './types'
import { parseIntesaXlsx } from './intesa'
import { parseBbvaXlsx } from './bbva'
import { parseRevolutCsv } from './revolut'
import { parsePosteXlsx } from './poste'
import { parseTradeCsv } from './trade'
import { parseDirectaCsv } from './directa'

export const PARSERS: Record<string, BankParser> = {
  intesa_xlsx:  parseIntesaXlsx,
  bbva_xlsx:    parseBbvaXlsx,
  revolut_csv:  parseRevolutCsv,
  poste_xlsx:   parsePosteXlsx,
  trade_csv:    parseTradeCsv,
  directa_csv:  parseDirectaCsv,
}
