import Schema from '@deepseek-ai/schemastery';
import { readFileSync, existsSync, readdirSync, mkdirSync, renameSync, writeFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { composeForecastSummary, forecast, groupRecordsByCurrency, renderForecast } from './forecast.js';
export const name = 'spend-forecast';
export const inject = ['commands'];
export const Config = Schema.object({
    enabled: Schema.boolean().default(true),
    dataDir: Schema.string().default(''),
    budgetMajor: Schema.number().default(20),
    windowDays: Schema.natural().default(7),
    longWindowDays: Schema.natural().default(30),
    forecastPath: Schema.string().default('~/.dsh/spend-forecast/forecast.json'),
});
export function expandHome(path) {
    if (path === '~')
        return homedir();
    if (path.startsWith('~/') || path.startsWith('~\\'))
        return join(homedir(), path.slice(2));
    return path;
}
export function readLedger(dataDir) {
    const records = [];
    let skipped = 0;
    if (!existsSync(dataDir))
        return { records, skipped };
    if (!statSync(dataDir).isDirectory())
        throw new Error(`dataDir 不是目录: ${dataDir}`);
    for (const name of readdirSync(dataDir).filter((file) => /^ledger-\d{4}-(0[1-9]|1[0-2])\.jsonl$/.test(file)).sort()) {
        const file = join(dataDir, name);
        if (!statSync(file).isFile())
            continue;
        for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
            if (!line.trim())
                continue;
            try {
                const value = JSON.parse(line);
                // the forecast touches .at (slice/Date.parse) and .costMicros — a line
                // missing either would throw mid-aggregation, so it's skipped instead
                if (typeof value?.at !== 'string' || Number.isNaN(Date.parse(value.at))) {
                    skipped++;
                    continue;
                }
                if (value.costMicros !== undefined && (typeof value.costMicros !== 'number' || !Number.isFinite(value.costMicros) || value.costMicros < 0)) {
                    skipped++;
                    continue;
                }
                if (value.currency !== undefined && typeof value.currency !== 'string') {
                    skipped++;
                    continue;
                }
                if (value.modelId !== undefined && typeof value.modelId !== 'string') {
                    skipped++;
                    continue;
                }
                if (value.provider !== undefined && typeof value.provider !== 'string') {
                    skipped++;
                    continue;
                }
                records.push(value);
            }
            catch {
                skipped++;
            }
        }
    }
    return { records, skipped };
}
export function apply(ctx, config) {
    const log = ctx.logger('spend-forecast');
    if (!config.enabled)
        return void log.info('disabled by config');
    const dataDir = config.dataDir ? expandHome(config.dataDir) : join(homedir(), '.dsh', 'cost-ledger');
    // Startup probe contract (family convention): a bad window must fail startup,
    // never limp along rendering a forecast built on a nonsensical window.
    if (!Number.isInteger(config.windowDays) || config.windowDays < 1)
        throw new TypeError('spend-forecast: windowDays must be a positive integer');
    if (!Number.isInteger(config.longWindowDays) || config.longWindowDays < 1)
        throw new TypeError('spend-forecast: longWindowDays must be a positive integer');
    if (!Number.isFinite(config.budgetMajor) || config.budgetMajor < 0)
        throw new TypeError('spend-forecast: budgetMajor must be a non-negative finite number');
    const forecastPath = config.forecastPath ? expandHome(config.forecastPath) : join(homedir(), '.dsh', 'spend-forecast', 'forecast.json');
    /** temp+rename atomic write — other plugins read this mid-flight. */
    const publish = (summary) => {
        try {
            mkdirSync(dirname(forecastPath), { recursive: true });
            const tmp = `${forecastPath}.${process.pid}.tmp`;
            writeFileSync(tmp, JSON.stringify(summary, null, 2) + '\n', 'utf8');
            renameSync(tmp, forecastPath);
        }
        catch (error) {
            log.warn(`forecast publish failed: ${String(error)}`);
        }
    };
    ctx.commands.register({
        name: 'forecast',
        description: '花费预测：7/30 天双窗日均与趋势、月末预测、烧完预算的日期、按模型分解（读 cost-ledger 台账）',
        handler: (args) => {
            const raw = String(args?.rawInput ?? '').trim();
            if (raw)
                return { kind: 'error', text: '用法：/forecast（不接受参数）' };
            try {
                const { records, skipped } = readLedger(dataDir);
                if (!records.length)
                    return { kind: 'error', text: `台账为空（${dataDir}）。先装 dsh-plugin-cost-ledger 积累数据。` };
                // Rank currencies using the existing most-frequent-currency convention,
                // but calculate and show every currency independently.
                const spendRecords = records.filter((record) => (record.costMicros ?? 0) > 0);
                const groups = [...groupRecordsByCurrency(spendRecords.length ? spendRecords : records).entries()]
                    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
                const dominant = groups[0][0];
                const mixed = groups.length > 1;
                const now = new Date();
                const forecasts = groups.map(([currency, scoped]) => {
                    // The configured budget has no separate currency field; preserve its
                    // prior association with the primary currency and never apply it twice.
                    const budget = currency === dominant && currency !== 'UNKNOWN' ? config.budgetMajor : null;
                    return { currency, result: forecast(scoped, now, config.windowDays, budget, config.longWindowDays) };
                });
                const primary = forecasts[0];
                const notes = [];
                if (mixed) {
                    notes.push(`混合币种，未换算：${forecasts.map(({ currency }) => currency).join('、')} 分别预测，不进行汇率合并`);
                }
                if (dominant === 'UNKNOWN') {
                    notes.push(`台账记录缺少币种标签，金额以 ? 标注${config.budgetMajor > 0 ? '，未应用月度预算' : ''}`);
                }
                else if (mixed && config.budgetMajor > 0) {
                    notes.push(`预算仅应用于 ${dominant}`);
                }
                if (skipped > 0)
                    notes.push(`台账里有 ${skipped} 行损坏/不完整被跳过`);
                const sections = forecasts.map(({ currency, result }) => {
                    const rendered = renderForecast(result, currency);
                    return mixed ? `【${currency}】\n${rendered}` : rendered;
                });
                const text = sections.join('\n\n') + (notes.length ? `\n⚠ ${notes.join('；')}` : '');
                publish(composeForecastSummary(primary.result, primary.currency));
                return { kind: 'success', text };
            }
            catch (error) {
                return { kind: 'error', text: `读取台账失败（dataDir: ${dataDir}）：${error instanceof Error ? error.message : String(error)}` };
            }
        },
    });
    log.info(`mounted · dataDir=${dataDir} budget=${config.budgetMajor}`);
}
//# sourceMappingURL=plugin.js.map