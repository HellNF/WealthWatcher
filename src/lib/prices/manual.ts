// src/lib/prices/manual.ts — User-entered prices for instruments with price_source 'manual'.
import { sqlite } from '@/db'
import { getInstrument, updateInstrumentPrice } from '@/lib/instruments'
import { recordObservation } from './observations'

/**
 * Store a manual price as the instrument's current price and record its provenance.
 * With onlyIfNewer, an older price never replaces a more recent one (used when the
 * price comes from a back-dated transaction). Returns true if the price was applied.
 */
export function setManualPrice(
  instrumentId: number,
  price: string,
  asOfEpoch: number,
  options: { onlyIfNewer?: boolean } = {},
): boolean {
  const n = Number(price)
  if (!Number.isFinite(n) || n <= 0) throw new Error('Prezzo non valido')
  return sqlite.transaction(() => {
    const instrument = getInstrument(instrumentId)
    if (!instrument) throw new Error('Strumento non trovato')
    if (options.onlyIfNewer && instrument.last_price_at && asOfEpoch < instrument.last_price_at) return false
    updateInstrumentPrice(instrumentId, price, asOfEpoch)
    recordObservation(
      instrumentId,
      { price, currency: instrument.currency, asOf: asOfEpoch, source: 'manual', kind: 'manual' },
      Math.floor(Date.now() / 1000),
    )
    return true
  })()
}
