// SPDX-License-Identifier: UNLICENSED
const CBR_URL = 'https://www.cbr.ru/scripts/XML_daily.asp';

export function parseUsdRate(xml) {
    const entries = xml.match(/<Valute\b[^>]*>[\s\S]*?<\/Valute>/g) || [];
    const usd = entries.find(entry => /<CharCode>\s*USD\s*<\/CharCode>/.test(entry));
    const value = usd?.match(/<Value>\s*(\d+(?:[,.]\d+)?)\s*<\/Value>/)?.[1];
    const nominal = usd?.match(/<Nominal>\s*(\d+)\s*<\/Nominal>/)?.[1];
    const rate = Number(value?.replace(',', '.')) / Number(nominal);
    if (!Number.isFinite(rate) || rate <= 0 || rate > 100000) {
        throw new Error('invalid USD rate in CBR response');
    }
    return rate;
}

export function createCbrRateUpdater({ store, synchronized, fetchImpl = fetch, log = console.error, now = () => new Date() }) {
    let inFlight;
    return function update() {
        if (inFlight) return inFlight;
        inFlight = (async () => {
            try {
                const response = await fetchImpl(CBR_URL, { signal: AbortSignal.timeout(10_000), redirect: 'error' });
                const bytes = new Uint8Array(await response.arrayBuffer());
                if (bytes.byteLength > 1_000_000) throw new Error('CBR response too large');
                const rate = parseUsdRate(new TextDecoder('windows-1251').decode(bytes));
                await synchronized(() => {
                    store.save({ ...store.config, billing: {
                        ...store.config.billing, usdToRubRate: rate, usdToRubRateUpdatedAt: now().toISOString()
                    } });
                });
            } catch (error) {
                log(`CBR exchange rate update failed: ${error?.message ?? 'unknown error'}`);
            }
        })().finally(() => { inFlight = undefined; });
        return inFlight;
    };
}
