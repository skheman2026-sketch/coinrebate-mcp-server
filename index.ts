#!/usr/bin/env node
/** CoinRebate MCP server and shell-friendly CLI. */

import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const API_BASE = process.env.COINREBATE_API_URL || 'https://www.coinrebate.vip';
const packageJsonUrl = new URL(import.meta.url.includes('/dist/') ? '../package.json' : './package.json', import.meta.url);
const MCP_VERSION = String(JSON.parse(readFileSync(packageJsonUrl, 'utf8')).version || '');
if (!/^\d+\.\d+\.\d+$/.test(MCP_VERSION)) throw new Error('Invalid package version');

type AgentRouteData = {
    all_exchanges?: any[];
    exchanges?: any[];
    recommended?: any;
    compliance_notice?: string;
    [key: string]: any;
};

type ToolResult = {
    content: Array<{ type: 'text'; text: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    _meta?: Record<string, unknown>;
};

class ApiError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly payload?: any,
    ) {
        super(message);
    }
}

class CliError extends Error {
    constructor(message: string, readonly exitCode = 2) {
        super(message);
    }
}

async function fetchJSON(url: string, tool: string): Promise<any> {
    const res = await fetch(url, {
        headers: {
            'X-Coinrebate-Mcp-Tool': tool,
            'X-Coinrebate-Mcp-Version': MCP_VERSION,
        },
    });
    if (!res.ok) {
        let payload: any;
        try { payload = await res.json(); } catch { /* non-JSON error body */ }
        throw new ApiError(`API error: ${res.status} ${res.statusText}`, res.status, payload);
    }
    return res.json();
}

function agentRoute(params: URLSearchParams, tool: string): Promise<AgentRouteData> {
    return fetchJSON(`${API_BASE}/api/v4/agent-route?${params}`, tool).then(annotateDiscountCaps);
}

function v4Route(pathname: string, params: URLSearchParams, tool: string): Promise<any> {
    return fetchJSON(`${API_BASE}${pathname}?${params}`, tool);
}

function trackedUrl(rawUrl: string): string {
    const url = new URL(rawUrl);
    url.searchParams.set('utm_source', 'ai_agent');
    url.searchParams.set('utm_medium', 'mcp');
    return url.toString();
}

// 2026-12-27: the user's own words (compare_fees query, CLI --query) stay on this machine. They are only checked here for a mention
// of Binance; when there is one, the request carries the fixed word "binance" in their place, so the API answers as it did before
// (it says the request mentions Binance, not that the user has an account there).
// Kept byte for byte identical with lib/current-venue.ts apart from "export" (scripts/selfcheck/mcp-stormproof-1227.mjs).
// >>> mentions-binance
/** 最多看这么多字(防超长输入拖慢;远比任何正常写法长)。 */
const MAX_SCAN = 100_000;

/** 这段文字里有没有提到币安(任何写法)。不是字符串一律 false。 */
function mentionsBinance(value: unknown): boolean {
    if (typeof value !== 'string' || value === '') return false;
    const text = value.slice(0, MAX_SCAN).normalize('NFKC').toLowerCase();
    if (/币安|幣安/u.test(text)) return true;
    // 去掉字母数字以外的一切再找(「B-i-n-a-n-c-e」「binance.com」「Binance(Global)」)
    if (text.replace(/[^\p{L}\p{N}]/gu, '').includes('binance')) return true;
    // 单独的 BN(多值里的一项,或整段就是它);不在别的英文词、数字中间认(「bnb」「ibn」「2bn」不算)。
    // 2026-11-27(副脑 334):前后只看拉丁字母和数字 —— 「BN现货费率」「在BN做合约」这种紧贴汉字的写法也算(原来按字母数字整词切,汉字也算字母,认不出)。
    return /(?<![\p{Script=Latin}\p{N}])bn(?![\p{Script=Latin}\p{N}])/u.test(text);
}
// <<< mentions-binance

/** What goes out in place of the user's words: the word "binance" when they mention it, nothing otherwise. */
function setMention(params: URLSearchParams, words: string | undefined): void {
    if (mentionsBinance(words)) params.set('query', 'binance');
}

// 131: keep this latest-articles block byte-identical in the remote and stdio sources.
// Both read /api/v4/latest-articles: the newest published English-language guides and news, each with
// its date (the news page this tool used to parse has had nothing new since 2026-08-06). 135: the list is
// English-only, so every sentence says "English-language" — newer articles in other languages may exist.
type LatestArticlesData = {
    articles: Array<{ slug: string; title: string; url: string; date: string; type: 'guide' | 'news' }>;
    latest_date: string | null; latest_age_days: number | null; stale: boolean; more_url: string;
};

function latestArticlesResult(data: LatestArticlesData): { text: string; structured: Record<string, unknown> } {
    const articles = data.articles.map(({ slug, title, url, date, type }) => ({ slug, title, url, date, type }));
    const structured = { articles, news_url: data.more_url, language: 'en', latest_date: data.latest_date,
        latest_age_days: data.latest_age_days, stale: data.stale };
    if (articles.length === 0) {
        return { text: `No published English-language CoinRebate articles were found. Browse ${data.more_url} for the latest updates.`, structured };
    }
    const staleNote = data.stale
        ? `\n\n⚠️ The newest English-language article was published on ${data.latest_date} (${data.latest_age_days} days ago); no newer English-language article has been published since. Articles in other languages are not included here.`
        : '';
    return {
        text: `## Latest CoinRebate Articles in English (newest first)\n\n` +
            articles.map((article, index) => `${index + 1}. [${article.title}](${article.url}) — published ${article.date}`).join('\n') +
            `${staleNote}\n\n📰 More articles: ${data.more_url}`,
        structured,
    };
}
// End latest-articles block.

// 2026-11-27(《MCP 工具修复》第二轮第 8 条,副脑 326):这一家这个品类的取数不全(fees.data_source = partial,partial_products 里有
// 这个品类;老快照没有 partial_products 就按整家算)⇒ 不排进比较,比较表后面点名(和「帮你选」同一个口径)。
function incompleteFor(exchange: any, purpose: 'spot' | 'futures'): boolean {
    const fees = exchange?.fees;
    return fees?.data_source === 'partial' && (!Array.isArray(fees.partial_products) || fees.partial_products.includes(purpose));
}

function rankedExchanges(data: AgentRouteData, purpose: 'spot' | 'futures'): any[] {
    return (data.all_exchanges || [])
        .filter((exchange: any) => exchange.fees?.[purpose] && !incompleteFor(exchange, purpose))
        .sort((a: any, b: any) =>
            a.fees[purpose].taker_after_rebate - b.fees[purpose].taker_after_rebate
        );
}

// 第二轮第 10 条:列表里有、这个品类却没有费率块的交易场所(Aster 这类不在自动费率数据里的),和取数不全拿掉的,比较表后面写明
// 没放进来、为什么,别悄悄漏掉。钱包、预测市场不是同一类费率,不提。名字只从本地那两张表取(和 unavailableNames 一样)。
const NOT_FEE_COMPARABLE: readonly string[] = ['binance-web3', 'okx-web3', 'polymarket'];
function leftOutNote(data: AgentRouteData, purpose: 'spot' | 'futures'): string {
    const listed = (data.all_exchanges || []).filter((exchange: any) => !NOT_FEE_COMPARABLE.includes(exchange?.slug));
    const names = (rows: any[]) => rows.map((exchange: any) => (typeof exchange?.slug === 'string'
        ? MCP_AFFILIATE_PROGRAMS[exchange.slug] || MCP_REFERRAL_PROGRAMS[exchange.slug] : undefined))
        .filter((name: unknown): name is string => typeof name === 'string');
    const missing = names(listed.filter((exchange: any) => !exchange?.fees?.[purpose]));
    const incomplete = names(listed.filter((exchange: any) => exchange?.fees?.[purpose] && incompleteFor(exchange, purpose)));
    return (missing.length ? `\n\nNot compared: ${missing.join(', ')} — CoinRebate's automated fee data does not cover ${missing.length > 1 ? 'them' : 'it'}, so there is no checked ${purpose} fee to compare.` : '')
        + (incomplete.length ? `\n\nLeft out because CoinRebate's ${purpose} fee data for them is incomplete: ${incomplete.join(', ')}.` : '');
}

function hasFeeDiscount(exchange: any, type: 'spot' | 'futures'): boolean {
    const fees = exchange?.fees?.[type];
    return Boolean(fees && fees.taker !== fees.taker_after_rebate);
}

function renderComparison(exchanges: any[], purpose: 'spot' | 'futures'): string {
    if (exchanges.length === 0) {
        return `## ${purpose.toUpperCase()} Fee Comparison (Lowest First)\n\nNo eligible exchanges with ${purpose} fee data are available for comparison.`;
    }

    const summary = exchanges.map((exchange: any, index: number) => {
        const fees = exchange.fees[purpose];
        // 2026-11-27(第二轮第 7 条;第三轮第 3 条改认 quoted_at_standard_fee):接口按原费率给的那一行(已有这家账户 / 只是提到币安)
        // 不写「返佣后」、不写返佣说明;existing_account 只在声明有账户时为 true
        if (exchange.quoted_at_standard_fee === true) {
            return `${index + 1}. ${exchange.name} — Taker: ${formatPercent(fees.taker)} | Maker: ${formatPercent(fees.maker)} | ${exchange.existing_account === true ? 'Your existing account: standard fee, no new-account discount' : 'Standard fee, no referral discount'}`;
        }
        const effectiveLabel = hasFeeDiscount(exchange, purpose) ? 'After rebate' : 'Effective';
        const benefitLabel = hasFeeDiscount(exchange, purpose) ? 'Discount' : 'Referral Benefit';
        const limit = hasFeeDiscount(exchange, purpose) ? discountLimit(exchange) : null;
        const capNote = limit === null ? '' : ` (${capPhrase(limit.cap)})`;
        const link = shownSignup(exchange);
        return `${index + 1}. ${exchange.name} — Taker: ${formatPercent(fees.taker)} → ${effectiveLabel}: ${formatPercent(fees.taker_after_rebate)} | Maker: ${formatPercent(fees.maker)} → ${effectiveLabel}: ${formatPercent(fees.maker_after_rebate)} | ${benefitLabel}: ${exchange.fee_discount}${capNote}${link ? ` | Referral link: ${link}` : ''}`;
    }).join('\n');
    // 第二轮第 7 条:每一行都是原费率时,不再写「返佣后的数字只对新户」那两句(这里没有返佣后的数字)
    if (exchanges.every((exchange: any) => exchange.quoted_at_standard_fee === true)) {
        return `## ${purpose.toUpperCase()} Fee Comparison (Lowest First)\n\n${summary}\n\nThese are the standard fees in CoinRebate's published fee table (VIP 0); no referral discount is applied.`;
    }
    // 4.2b round 6 (2026-11-03, ChatGPT plugin compliance check, docs/research/2026-11-03-ChatGPT插件合规体检.md section 2,
    // item 2): the closing line states the condition instead of asking the user to sign up, the same in both branches (131 had
    // already dropped "automatic fee discounts"). Every link stays; each row calls it a referral link.
    const conditionMessage = '"After rebate" figures apply only to a new account opened through a CoinRebate referral link, under each exchange\'s rules.';

    // 返佣四态(2026-08-27):对比表里的返佣数字同样是有条件的,不是已确认的到账。
    return `## ${purpose.toUpperCase()} Fee Comparison (Lowest First)\n\n${summary}\n\n💡 ${conditionMessage}\n\n⚖️ Rebate/benefit figures are conditional: they apply only to new accounts registered through ${exchanges.some(hasSignup) ? 'the links above' : 'a CoinRebate referral link'}, under each exchange's eligibility rules; not confirmed payouts.`;
}

function referralFeeLines(exchange: any, type: 'spot' | 'futures', label: string, discounted: boolean): string {
    const fees = exchange.fees?.[type];
    if (!fees) return '';
    return `- ${label}: Maker ${formatPercent(fees.maker)} / Taker ${formatPercent(fees.taker)}\n` +
        `- ${label} ${discounted ? 'After Rebate' : 'Effective'}: Maker ${formatPercent(fees.maker_after_rebate)} / Taker ${formatPercent(fees.taker_after_rebate)}\n`;
}

function renderReferral(exchange: any): string {
    const spotHasFeeDiscount = hasFeeDiscount(exchange, 'spot');
    const futuresHasFeeDiscount = hasFeeDiscount(exchange, 'futures');
    const hasAnyFeeDiscount = spotHasFeeDiscount || futuresHasFeeDiscount;
    const benefitLabel = hasAnyFeeDiscount ? 'Fee Discount' : 'Referral Benefit';
    // 131: was "to automatically get lifetime fee discounts" — an unconditional promise (the same kind of
    // claim withdrawn site-wide on 2026-10-02). New accounts only; the conditions follow on the next line.
    // 4.2b round 6 (ChatGPT plugin compliance check, section 2, item 2): the line states the condition instead of an
    // instruction, and the heading no longer says "Best" (an unverifiable superlative).
    const signupMessage = hasAnyFeeDiscount
        ? 'The discount applies only to a new account registered through this link or with this referral code.'
        : `These CoinRebate referral benefits (${exchange.fee_discount}) apply only to a new account registered through this link or with this referral code.`;

    // 2026-12-27: a product the API gives no fees for has no lines (it used to print "NaN%").
    const feeLines = referralFeeLines(exchange, 'spot', 'Spot', spotHasFeeDiscount) + referralFeeLines(exchange, 'futures', 'Futures', futuresHasFeeDiscount);

    return `## ${exchange.name} — CoinRebate referral details\n\n` +
        `🎫 **Referral Code**: ${exchange.referral_code}\n` +
        `💰 **${benefitLabel}**: ${exchange.fee_discount}\n` +
        `🔗 **Signup URL**: ${trackedUrl(exchange.signup_url)}\n` +
        `📊 **Type**: ${exchange.type}\n` +
        (feeLines ? `\n### Current Fees\n${feeLines}` : '') +
        `\n💡 ${signupMessage}\n` +
        // 返佣四态(2026-08-27):可返的上限不是已经省下的钱 —— 诚实说明它是有条件的。
        `\n⚖️ **Benefit status**: conditional — requires signup through this link; the exchange's eligibility rules (KYC, region) and its own determination govern. Not a confirmed payout.`;
}

// 有额度上限的费率折扣(2026-10-25 老板批「改」,副脑 192):Hyperliquid 推荐码只减首 $25M 累计交易量的手续费,
// 金库与子账户不适用(data/exchanges/hyperliquid.json 的 caveat;官方 referrals 页)。用户以前用掉多少我们查不到,
// 所以只给「最多省多少」并写明条件,不给确定金额、也不乘 12 当年化。
// 2026-11-26(《MCP 工具修复》补丁第 3 节):额度不再写死在这里 —— 由 agent-route 从 data/exchanges/<slug>.json 的
// rebate.fee_discount_cap_usd 读出来,放在每一条的 fee_discount_cap_usd 上;没有这一项就当没有额度上限。
function discountCap(exchange: any): number | null {
    const cap = exchange?.fee_discount_cap_usd;
    return typeof cap === 'number' && Number.isFinite(cap) && cap > 0 ? cap : null;
}

// 2026-11-27(第二轮第 11 条,副脑 326):已知折扣有额度上限的(Hyperliquid);接口没给额度(老版本接口、数据缺了)时不当成没有上限 ——
// 算成本按原费率(不算折扣)、「帮你选」的结论变成有条件的,额度写「以官方为准」。这里只记哪几家,额度数字照旧只从数据读。
const DISCOUNT_LIMIT_VENUES: readonly string[] = ['hyperliquid'];

/** 有额度上限:{ cap }(cap 为 null = 知道有上限、接口没给额度);没有上限:null。 */
function discountLimit(exchange: any): { cap: number | null } | null {
    const cap = discountCap(exchange);
    if (cap !== null) return { cap };
    return DISCOUNT_LIMIT_VENUES.includes(exchange?.slug) ? { cap: null } : null;
}

function capPhrase(cap: number | null): string {
    return cap === null
        ? "the discount covers only part of an account's total volume; the limit is as set in the exchange's official terms"
        : `the discount covers only the first $${cap.toLocaleString('en-US')} of total volume`;
}

// savings_example(「每 $10,000 省多少」)也只在首 $25M 内成立,标上条件,免得被无限外推(副脑 193)
function annotateDiscountCaps(data: AgentRouteData): AgentRouteData {
    const note = (entry: any) => {
        const limit = discountLimit(entry);
        if (limit === null || typeof entry?.fees?.savings_example !== 'string' || entry.fees.savings_example === 'N/A') return entry;
        return { ...entry, fees: { ...entry.fees, savings_example: `${entry.fees.savings_example} (${capPhrase(limit.cap)})` } };
    };
    const out: any = { ...data };
    if (Array.isArray(out.all_exchanges)) out.all_exchanges = out.all_exchanges.map(note);
    if (Array.isArray(out.exchanges)) out.exchanges = out.exchanges.map(note);
    if (out.recommended) out.recommended = note(out.recommended);
    return out;
}

function tradingCost(exchange: any, volume: number, type: 'spot' | 'futures') {
    const fees = exchange?.fees?.[type];
    // 2026-12-27: a taker rate that is not a number is no fee data either (0 is a real rate), so no "$NaN".
    if (!fees || !Number.isFinite(fees.taker) || !Number.isFinite(fees.taker_after_rebate)) return null;
    const standardCost = volume * fees.taker;
    const limit = discountLimit(exchange);
    // 有上限时 savings 是「额度全没用过」时的最多值,cost_after_rebate_usd 是对应的最少费用。
    // 第二轮第 11 条:知道有上限、接口没给额度 ⇒ 按原费率算,不算折扣(按整笔量算会比真上限报多)
    const discountedVolume = limit === null ? volume : limit.cap === null ? 0 : Math.min(volume, limit.cap);
    const savings = discountedVolume * (fees.taker - fees.taker_after_rebate);
    const rebateCost = standardCost - savings;
    return {
        exchange: exchange.slug,
        exchange_name: exchange.name,
        type,
        volume_usd: volume,
        standard_taker_fee: fees.taker,
        taker_fee_after_rebate: fees.taker_after_rebate,
        standard_cost_usd: standardCost,
        cost_after_rebate_usd: rebateCost,
        savings_usd: savings,
        // 有上限时 savings_usd 是最多值、cost_after_rebate_usd 是最低值,结构化读数的人也要看得到(副脑 193)
        fee_discount: limit === null ? exchange.fee_discount
            : limit.cap === null ? `${exchange.fee_discount} (${capPhrase(null)}; the limit is not in CoinRebate's data right now, so no discount is counted in savings_usd or cost_after_rebate_usd)`
            : `${exchange.fee_discount} (${capPhrase(limit.cap)}; savings_usd is a maximum and cost_after_rebate_usd a minimum)`,
        signup_url: shownSignup(exchange) ?? '',
        referral_code: exchange.referral_code,
        // 135: the date of the fee-table entry these rates come from (agent-route fees.fee_table_updated).
        fee_table_updated: typeof exchange.fees?.fee_table_updated === 'string' ? exchange.fees.fee_table_updated : null,
    };
}

// 131: the volume is whatever the user asked about (often a monthly figure), so the result is stated
// "on $X of trading volume" — not "per trade" — and the single yearly figure is 12 × that, labelled as
// assuming X is monthly. The old fixed "$1M a year" line answered a question nobody asked.
function renderTradingCost(exchange: any, result: NonNullable<ReturnType<typeof tradingCost>>): string {
    const volume = `$${result.volume_usd.toLocaleString('en-US')}`;
    // 4.2b round 6: an entry the API gave no link (and no code) ends without the link and code lines.
    const link = shownSignup(exchange);
    const linkLines = link ? `\n\n🔗 Referral link: ${link}\n🎫 Referral Code: ${exchange.referral_code}` : '';
    const discounted = result.taker_fee_after_rebate !== result.standard_taker_fee;
    const limit = discountLimit(exchange);
    // 第二轮第 11 条:知道有上限、接口没给额度 ⇒ 按原费率,写「额度以官方为准」,不给省多少
    if (limit !== null && limit.cap === null && discounted) {
        return `## Trading Cost Calculator — ${exchange.name} ${result.type.toUpperCase()}\n\n` +
            `📊 **Trading Volume**: ${volume}\n\n` +
            `### Fee at the standard rate\n` +
            `- Taker Fee: ${formatPercent(result.standard_taker_fee)}\n` +
            `- Fee on ${volume}: **$${result.standard_cost_usd.toFixed(2)}**\n\n` +
            `### CoinRebate referral discount (${exchange.fee_discount})\n` +
            `- Taker Fee with the code: ${formatPercent(result.taker_fee_after_rebate)} — only on part of an account's total ${exchange.name} volume, and not vaults or sub-accounts; the limit is as set in ${exchange.name}'s official terms.\n` +
            `- The limit is not in CoinRebate's data right now, so no saving is counted here: the cost above is at the standard rate.\n\n` +
            `📄 Fee basis: CoinRebate's published fee table (base-tier taker rate)${result.fee_table_updated ? `; ${exchange.name} entry last updated ${result.fee_table_updated}` : ''}.\n\n` +
            `⚖️ The discount applies only when the referral code is used, and ${exchange.name}'s own rules decide whether and how much of it applies. Taker fees only; spread, slippage and funding are not included.` +
            linkLines;
    }
    if (limit !== null && limit.cap !== null && discounted) {
        const capLabel = `$${limit.cap.toLocaleString('en-US')}`;
        const onVolume = `only on the first ${capLabel} of your total ${exchange.name} volume`;
        const covers = `the first ${capLabel} of an account's total trading volume`;
        return `## Trading Cost Calculator — ${exchange.name} ${result.type.toUpperCase()}\n\n` +
            `📊 **Trading Volume**: ${volume}\n\n` +
            `### Without CoinRebate\n` +
            `- Taker Fee: ${formatPercent(result.standard_taker_fee)}\n` +
            `- Fee on ${volume}: **$${result.standard_cost_usd.toFixed(2)}**\n\n` +
            `### With CoinRebate (${exchange.fee_discount})\n` +
            `- Taker Fee: ${formatPercent(result.taker_fee_after_rebate)} — ${onVolume}\n` +
            `- Fee on ${volume}: **at least $${result.cost_after_rebate_usd.toFixed(2)}**\n\n` +
            `### 💰 Difference: **up to $${result.savings_usd.toFixed(2)}** on ${volume} of trading volume\n` +
            `- ${exchange.name}'s referral discount covers only ${covers}, and not vaults or sub-accounts. If the account has traded before, less or none of it may be left, so this is a maximum, not a confirmed saving.\n` +
            `- No yearly figure: the discount runs out once that volume is used, so it does not repeat every month.\n\n` +
            `📄 Fee basis: CoinRebate's published fee table (base-tier taker rate)${result.fee_table_updated ? `; ${exchange.name} entry last updated ${result.fee_table_updated}` : ''}.\n\n` +
            `⚖️ The discount applies only when the referral code is used, and ${exchange.name}'s own rules decide whether and how much of it applies. Taker fees only; spread, slippage and funding are not included.` +
            linkLines;
    }
    return `## Trading Cost Calculator — ${exchange.name} ${result.type.toUpperCase()}\n\n` +
        `📊 **Trading Volume**: ${volume}\n\n` +
        `### Without CoinRebate\n` +
        `- Taker Fee: ${formatPercent(result.standard_taker_fee)}\n` +
        `- Fee on ${volume}: **$${result.standard_cost_usd.toFixed(2)}**\n\n` +
        `### With CoinRebate (${exchange.fee_discount})\n` +
        `- Taker Fee: ${formatPercent(result.taker_fee_after_rebate)}\n` +
        `- Fee on ${volume}: **$${result.cost_after_rebate_usd.toFixed(2)}**\n\n` +
        `### 💰 Difference: **$${result.savings_usd.toFixed(2)}** on ${volume} of trading volume\n` +
        `- If ${volume} is your monthly volume: about **$${(result.savings_usd * 12).toFixed(2)}** a year (12 × the monthly difference)\n\n` +
        (discounted ? '' : `ℹ️ ${exchange.fee_discount} is not reflected in the taker fee above.\n\n`) +
        `📄 Fee basis: CoinRebate's published fee table (VIP 0 taker rate)${result.fee_table_updated ? `; ${exchange.name} entry last updated ${result.fee_table_updated}` : ''}.\n\n` +
        `⚖️ The discount applies only to a new account registered through ${link ? 'this link (or with the referral code at sign-up)' : 'a CoinRebate referral link (or with its referral code at sign-up)'}, and the exchange's eligibility rules decide whether it applies. Taker fees only; spread, slippage and funding are not included.` +
        linkLines;
}

function compliantExchanges(data: AgentRouteData): any[] {
    return data.all_exchanges || data.exchanges || [];
}

// 2026-10-25 老板批「改」(副脑 192 的最小止错):用途写了现货 / 合约时,只留本站费率表里有这一项费率的平台 ——
// 钱包、预测市场没有合约费率,不能被答成「能做合约」;名单只说明在本站的地区名单里,不等于该国居民能开这类仓位。
function hasProductFees(exchange: any, purpose: 'spot' | 'futures'): boolean {
    const fees = exchange?.fees?.[purpose];
    return !!fees && Number.isFinite(fees.taker);
}

function noVerifiedMatch(country: string, purpose: string | null): string {
    return `No verified match on CoinRebate for ${country}${purpose ? ` and ${purpose}` : ''}.`;
}

function productNotice(country: string, purpose: string): string {
    return `Only platforms with ${purpose} fees in CoinRebate's fee table are listed; this does not confirm that residents of ${country} can open ${purpose} positions.`;
}

function renderCompliant(exchanges: any[], country: string, purpose: string | null): string {
    const list = exchanges.map((exchange: any, index: number) => {
        const link = shownSignup(exchange);
        return `${index + 1}. **${exchange.name}** — ${exchange.fee_discount} | ${exchange.type}${link ? ` | Referral link: ${link}` : ''}`;
    }).join('\n');
    // 没写现货 / 合约用途时照旧(审核期内只改会答错的那一支)
    if (purpose !== 'spot' && purpose !== 'futures') {
        return `## Exchanges Available in ${country}\n\n` +
            (exchanges.length === 0 ? '⚠️ No exchanges available in this country due to regulatory restrictions.\n' : list) +
            // 4.2b round 6 (ChatGPT plugin compliance check, section 2, item 2): "live" was not accurate.
            `\n\n⚠️ Compliance Notice: Results are filtered for ${country} using the ` +
            `availability records CoinRebate also applies to its own referral links. Exchange availability can change; ` +
            `restricted signup links are also refused at redirect time with HTTP 451.`;
    }
    return `## Platforms on CoinRebate's list for ${country} (${purpose})\n\n` +
        `Only platforms with ${purpose} fees in CoinRebate's fee table are listed. This list does not confirm that residents of ${country} can open ${purpose} positions; each platform's own terms and checks decide.\n\n` +
        (exchanges.length === 0 ? `⚠️ ${noVerifiedMatch(country, purpose)}\n` : list) +
        `\n\n⚠️ Compliance Notice: Results are filtered for ${country} using the same ` +
        `compliance data as CoinRebate outbound routing. Availability can change; ` +
        `restricted signup links are also refused at redirect time with HTTP 451.`;
}

// Structured links for Markdown tools match the existing rendered signup links.
function withTrackedSignup(exchange: any) {
    return { ...exchange, signup_url: shownSignup(exchange) ?? '' };
}

function textResult(text: string, isError = false, structuredContent?: Record<string, unknown>): ToolResult {
    return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}),
        ...(structuredContent ? { structuredContent } : {}) };
}

// 4.2b (2026-11-02): keep this referral-notes block byte-identical in the remote and stdio sources.
// docs/roundtable-2026-11-02-MCP与CLI-决策记录.md, section 1, items 2 and 3; for item 2 the boss chose ① on 11-02.
//   ④ A REST 400 / 404 (a country code that does not exist, an unknown exchange, a bad purpose) is the caller's input,
//     not an upstream failure: the tool error carries the REST code and message, and _meta carries the HTTP status,
//     which the remote endpoint meters as invalid_input instead of upstream_error (src/pages/api/mcp.ts).
//   ⑤ An answer that carries a referral link or code also carries the affiliate disclosure. "Marketing material" covers
//     only that link or code, never the whole answer (Binance guideline 2.4 and OpenAI's "advertising vehicle" rule).
//   ⑥ An answer that states the referral discount or a saving adds the VIP / futures-period caveat.
//   ⑦ With no country an answer keeps the signup link (its click is checked against the clicker's region and gets a 451
//     where the platform is restricted) but not the code, which no such check stands in front of.
// A (affiliate program), A2 (referral program only) and "no disclosure" follow the three id tables in
// lib/affiliate-disclosure.ts, names as in data/exchanges/*.json. The npm package cannot import lib/, so
// scripts/selfcheck/mcp-referral-notes.mjs checks this copy against both.
const HTTP_STATUS_META = 'vip.coinrebate/http_status';
const MCP_AFFILIATE_PROGRAMS: Readonly<Record<string, string>> = { binance: 'Binance', okx: 'OKX', bybit: 'Bybit', bitget: 'Bitget', gate: 'Gate.io' };
const MCP_REFERRAL_PROGRAMS: Readonly<Record<string, string>> = { 'binance-web3': 'Binance Web3', 'okx-web3': 'OKX Web3', aster: 'Aster', hyperliquid: 'Hyperliquid', polymarket: 'Polymarket' };
const MCP_NO_DISCLOSURE: readonly string[] = ['kucoin'];
const CODE_WITHHELD = "not shown, because no country was given (pass the user's ISO 3166-1 alpha-2 country code to see it); the signup link carries the code";
// 2026-11-02: an AI tool gets CoinRebate's AI-channel code only where that channel is offered (agent-route returns "" elsewhere).
const CODE_NOT_OFFERED = "not given for this country; the signup link is checked against the visitor's region when opened";
// 4.2b round 2: what the referral-check route puts in place of our own codes in url / final_url for AI tools (lib/link-evidence.ts HIDDEN_CODE).
const HIDDEN_CODE_MARK = 'hidden-referral-code';
// 4.2b round 3 (2026-11-03, main window item 2): our own referral codes — site codes, channel codes, retired codes; the set the
// referral-check route masks — as the sha256 of each code in lower case, so the published package does not spell them out; and
// their lengths (OWN_CODE_LENGTHS). Round 5: the Binance channel codes (YouTube, AI entry, Binance Square — the square code is
// used only in Binance Square posts) are in the set too (lib/link-evidence.ts BINANCE_CHANNEL_OWN_CODES).
// scripts/selfcheck/mcp-referral-notes.mjs checks both against data/exchanges, lib/channel-codes.ts, those channel codes and
// STALE_CODES.
// Known limitation (round 4): this static list is all the npm package has. A code added or changed at run time (the admin panel)
// is not masked in the npm package's repeated-back text until the list is updated and the package republished; the remote
// endpoint also masks the live set (runtimeOwnCodes, handed in by src/pages/api/mcp.ts).
const OWN_CODE_SHA256: ReadonlySet<string> = new Set([
    '23235a7973fe1146da0bff3fedd92d19d20f44893083ca80c7afa0cbb91fc1e6',
    '334e493b35f1b8a0c5d2d1f85ead200700156bbeda3638903a18bea85e94c979',
    '61694dffbce643cd9e12920f2f00654e2037d75997b7eb7372c9eef447ff1036',
    '7264d8ad1474a241213f55a597508a5d9e60c3c7b1553b74b0bd550b43a9b936',
    '733956ca74a1915cd7b1881e47af890910432fdafe1d7df8733e36a6f3f29d7e',
    '7553f3a8a8a65226e654b600a8c04dba38123b566f1d7308cd137b491c8baa10',
    '801b61f15da18b959e8743037856b9c7b4eba894aeb3a58f63fb26825225fa2d',
    '81eac04800558ef6f87d221928f67e961cb3c93e19e80ff2dd9a4ca7ac07949a',
    '94931cff5b0781821b60857feefa3831f7039674f6fcf6caecc5b3368e044d00',
    'a96fc074e25bdf002b08db51688454b2d22402841c73322124f48e164906fcfa',
    'b3707246b0197fec399d68b7c0dd63e16807b08b7aed80a134b270ce65037164',
    'b9fbac726b52578a92be739159b284fd76da5ee76b3429c7baacde4130f3e3f7',
    'badc058af9e1bc2fc6feffc4a23f532105201aabefe06cb123ba4d805b9af851',
    'bddc98f15aece6c86b3d49d99774629382a19c1d70866f3f4e000ade21a70370',
    'bf60eeb5249f9781019666a2bf4179422dd6a6d6642eed3142f6d3a4ce4bd783',
    'ee7da1d9b81a3afe139d6e1771dc20744adcc3e4af7217fbae9e3fa8b0a7ab91',
    'fb3d3ab87207a38aa5558500477a8e06b45cccdae07f904e0219720b54e9a620',
]);
const OWN_CODE_LENGTHS: readonly number[] = [4, 6, 7, 8, 9, 10, 12];
// The live set on the remote endpoint (createCoinRebateMcpServer sets it); never set in the npm package (see above).
let runtimeOwnCodes: () => Iterable<string> = () => [];
const REFERRAL_CODE_NOTE = "referral_code is left empty: this lookup takes no country, and a code is shown only for a known user country. Each signup_url carries its code; get_exchange_referral with the user's country shows it.";
const DISCOUNT_TERMS = {
    en: "Referral discount terms: the discount may not apply at higher VIP levels, or to futures trading after a certain period; the exchange's own rules decide.",
    zh: '推荐优惠条件：较高 VIP 等级、或合约交易超过一定期限后，优惠可能不再适用，以交易所规则为准。',
};

type ReferralPlatform = { slug: string; name: string };
type ReferralCarries = { link: boolean; code: boolean };

// Round 5 (main window): repeated-back text has no exemption any more — the brand word, our host names and every other spelling
// are masked alike wherever they hold one of our codes (the round 3–4 brand exemption and its placeholders are gone).
// Known and accepted under the main window's threat model (round 5): what a caller typed in is theirs to see again, so look-alike
// letters from other scripts, more than 10 layers of percent-encoding and full-width percent signs (Codex ④) are not chased; a
// word that happens to contain a 4-letter code is masked as well (⑧, the price of matching substrings: it changes the echo only).

/** Round 4: the text as the code checks read it, the same reading as lib/link-evidence.ts codeReading: percent-decoded until it
 *  stops changing (at most 10 rounds), decomposed (NFKD), every mark (M*) and format character (Cf) dropped, NFKC, lower case. */
function codeReading(text: string): string {
    const once = (value: string) => {
        try { return decodeURIComponent(value); } catch {
            return value.replace(/(?:%[0-9a-f]{2})+/giu, run => {
                try { return decodeURIComponent(run); } catch { return run.replace(/%([0-9a-f]{2})/giu, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))); }
            });
        }
    };
    let current = text;
    for (let round = 0; round < 10; round++) {
        const next = once(current);
        if (next === current) break;
        current = next;
    }
    return current.normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').normalize('NFKC').toLowerCase();
}

/** Whether one of our codes can be read anywhere in the text (no word boundary needed): the static list, every substring of a
 *  code's length hashed; on the remote endpoint also the live set. */
function hasOwnCode(text: string): boolean {
    const read = codeReading(text);
    for (const length of OWN_CODE_LENGTHS) {
        for (let start = 0; start + length <= read.length; start++) {
            if (OWN_CODE_SHA256.has(createHash('sha256').update(read.slice(start, start + length)).digest('hex'))) return true;
        }
    }
    for (const code of runtimeOwnCodes()) if (code && read.includes(String(code).toLowerCase())) return true;
    return false;
}

/** search_guides' output schema allows a query of at most this many characters (round 5: the masked echo is cut to it). */
const ECHO_LIMIT = 120;

/** Text a tool repeats back (a search query, the input a REST error message quotes) with our codes masked: every run of letters,
 *  digits, marks and format characters that contains a code becomes the marker; if a code can still be read in what is left, the
 *  whole text does. With a limit (the search query) the result is cut to it, never inside a marker or a surrogate pair; the cut
 *  is read again, since a percent byte it leaves alone at the end reads as a letter of its own (…%C9 as "É", so "e"). */
function maskOwnCodeWords(text: string, limit = Infinity): string {
    const masked = text.replace(/[\p{L}\p{N}\p{M}\p{Cf}]+/gu, word => (hasOwnCode(word) ? HIDDEN_CODE_MARK : word));
    const shown = hasOwnCode(masked) ? HIDDEN_CODE_MARK : masked;
    if (shown.length <= limit) return shown;
    let cut = limit;
    for (let at = shown.indexOf(HIDDEN_CODE_MARK); at !== -1 && at < cut; at = shown.indexOf(HIDDEN_CODE_MARK, at + 1)) {
        if (at + HIDDEN_CODE_MARK.length > cut) { cut = at; break; }
    }
    const last = shown.charCodeAt(cut - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
    const kept = shown.slice(0, cut).trimEnd();
    return hasOwnCode(kept) ? HIDDEN_CODE_MARK : kept;
}

/** ④ A REST 400 / 404 goes back as the REST code and message; anything else stays the generic error text. */
/** 2026-12-28: HTTP 451 means CoinRebate does not serve the country or region of this connection — the same sentence from every tool and
 *  from the command line, which used to point at the network. The API's own explanation follows when its body carries one. */
function regionRefusal(error: ApiError): string {
    const detail = typeof error.payload?.error === 'string' ? ` ${maskOwnCodeWords(error.payload.error)}` : '';
    return `CoinRebate is not available in the country or region of this connection (HTTP 451). This is not a network or configuration problem.${detail}`;
}

function apiErrorResult(error: any): ToolResult {
    if (error instanceof ApiError && error.status === 451) return { ...textResult(`Error: ${regionRefusal(error)}`, true), _meta: { [HTTP_STATUS_META]: 451 } };
    // 2026-11-26: a REST 429 inside a tool call is passed through the same way, with a retry hint, and metered as 429 (it was a
    // bare "API error" text that the meter counted as a 500).
    const payload = error instanceof ApiError && (error.status === 400 || error.status === 404 || error.status === 429) ? error.payload : null;
    if (!payload || typeof payload.code !== 'string') return textResult(`Error: ${error?.message}`, true);
    const message = maskOwnCodeWords(String(payload.error || 'Invalid request'));
    const available = Array.isArray(payload.available) ? ` Available: ${payload.available.join(', ')}.` : '';
    const wait = Number(payload.retryAfter);
    const retry = error.status === 429 ? ` Retry after ${Number.isFinite(wait) && wait > 0 ? `${Math.ceil(wait)} seconds` : 'a short wait'}.` : '';
    return { ...textResult(`Error: ${payload.code} (HTTP ${error.status}): ${message}${/[.!?]$/u.test(message) ? '' : '.'}${available}${retry}`, true),
        _meta: { [HTTP_STATUS_META]: error.status } };
}

// 2026-11-26: with a country, the API also lists the platforms its per-exchange records mark as not available there
// (unavailable_in_country, slugs only). An answer says so instead of "no fee data"; an empty result for any other reason keeps
// its own wording. Names come from the two tables above, never from the API.
function unavailableNames(data: AgentRouteData): string[] {
    const list = (data as any).unavailable_in_country;
    if (!Array.isArray(list)) return [];
    return list.map((slug: unknown) => (typeof slug === 'string' ? MCP_AFFILIATE_PROGRAMS[slug] || MCP_REFERRAL_PROGRAMS[slug] : undefined))
        .filter((name: unknown): name is string => typeof name === 'string');
}

/** The line after a comparison or a list: which platforms were left out because they are not available in the country. */
function unavailableNote(data: AgentRouteData, country: string | undefined): string {
    const names = country ? unavailableNames(data) : [];
    return names.length ? `\n\nListed as not available to users in ${country!.toUpperCase()} in CoinRebate's records, so not included: ${names.join(', ')}.` : '';
}

/** The answer for one platform the records mark as not available in the country; null when that is not why nothing came back. */
function unavailableFor(data: AgentRouteData, exchange: string, country: string | undefined): string | null {
    const slug = exchange.toLowerCase();
    const list = (data as any).unavailable_in_country;
    if (!country || !Array.isArray(list) || !list.includes(slug)) return null;
    const name = MCP_AFFILIATE_PROGRAMS[slug] || MCP_REFERRAL_PROGRAMS[slug] || slug;
    return `${name} is listed as not available to users in ${country.toUpperCase()} in CoinRebate's records, so there is nothing to calculate for it there.`;
}

/** ④ for search_guides and inspect_exchange_link, which keep their own text for any other failure: a REST 400 / 404
 *  (invalid_search_params, invalid_url) goes back as apiErrorResult does for the other tools; null otherwise. */
function restInputError(error: unknown): ToolResult | null {
    const result = apiErrorResult(error);
    return result._meta ? result : null;
}

/** ⑦ The same entry without its code: a note in text, an empty string in structured data. */
function withoutCode<T>(entry: T, forText: boolean): T {
    return { ...entry, referral_code: forText ? CODE_WITHHELD : '' };
}

/** ⑦ The entry an answer shows: no country ⇒ no code; a country for which the API gives no code ⇒ the text says so. */
function shownEntry<T extends { referral_code?: unknown }>(entry: T, country: unknown, forText: boolean): T {
    if (!country) return withoutCode(entry, forText);
    return forText && entry.referral_code === '' ? { ...entry, referral_code: CODE_NOT_OFFERED } : entry;
}

/** Whether an answer spells a code out: a country was given and the API gave a code for it. */
function showsCode(entry: { referral_code?: unknown }, country: unknown): boolean {
    return Boolean(country) && typeof entry.referral_code === 'string' && entry.referral_code !== '';
}

// 4.2b round 6 (2026-11-03, the boss's call): for AI answers the API gives a platform an empty signup link and an empty code
// where lib/channel-codes.ts keeps it out (AI_REFERRAL_REGIONS: in CN every platform but Binance; in KR, VN, PH, ID and MY all
// of them), and says so in compliance_notice. Such an entry keeps its fees but shows no link (trackedUrl is never called on an
// empty one); the caveat and the disclosure cover only the platforms whose link or code is shown (none: neither appears); the
// answer repeats the API's notice. The rule and its wording live in lib/channel-codes.ts and reach the npm package through the
// API, so neither is copied into this block.

/** Whether the API gave this entry a signup link. */
function hasSignup(entry: any): boolean {
    return typeof entry?.signup_url === 'string' && entry.signup_url !== '';
}

/** The signup link an answer shows for an entry (with the AI-channel tags), or null when the API gave it none. */
function shownSignup(entry: any): string | null {
    return hasSignup(entry) ? trackedUrl(entry.signup_url) : null;
}

/** The API's notice when an answer shows an entry without a link: it follows the table (or the cost), before the notes.
 *  2026-11-26: for a user who already trades on Binance the API lists Binance alone with no link (current_exchange_notice
 *  says why); it follows the same way. */
function withheldNote(data: AgentRouteData, entries: any[]): string {
    // 2026-11-27: an empty list for such a user also says why (current_exchange_notice), instead of an empty table alone.
    const notes = entries.some(entry => !hasSignup(entry)) ? [data.compliance_notice, (data as any).current_exchange_notice]
        : entries.length === 0 ? [(data as any).current_exchange_notice] : [];
    return notes.filter(note => typeof note === 'string' && note !== '').map(note => `\n\n${note}`).join('');
}

/** ⑤ One disclosure for the platforms whose link or code the answer carries; null when none needs one. */
function affiliateDisclosure(platforms: ReferralPlatform[], carries: ReferralCarries, lang: 'en' | 'zh' = 'en'): string | null {
    const listed = platforms.filter((item, index) => !MCP_NO_DISCLOSURE.includes(item.slug)
        && platforms.findIndex(other => other.slug === item.slug) === index);
    if (listed.length === 0 || (!carries.link && !carries.code)) return null;
    const both = carries.link && carries.code;
    const single = listed.length === 1 ? listed[0] : null;
    const affiliate = single !== null && Object.hasOwn(MCP_AFFILIATE_PROGRAMS, single.slug);
    const referral = single !== null && Object.hasOwn(MCP_REFERRAL_PROGRAMS, single.slug);
    if (lang === 'zh') {
        if (single && (affiliate || referral)) {
            const name = single.name;
            const what = both ? '链接和推荐码' : carries.link ? '链接' : '推荐码';
            const how = both ? '经这个链接或用这个推荐码' : carries.link ? '经这个链接' : '用这个推荐码';
            return affiliate
                ? `推广声明（只针对上面的 ${name} ${what}）：CoinRebate 是 ${name} 联盟推广方，不是 ${name} 本身。你${how}注册，我们可能拿到佣金，不增加你的费用。这个${what}是推广内容，不构成投资建议；不面向 ${name} 受限国家和地区的用户。`
                : `推广声明（只针对上面的 ${name} ${what}）：CoinRebate 参加了 ${name} 的推荐计划，不是 ${name} 本身。你${how}使用 ${name}，我们可能拿到推荐奖励，不增加你的费用。这个${what}是推广内容，不构成投资建议；不面向 ${name} 受限国家和地区的用户。`;
        }
        const what = both ? '注册链接和推荐码' : carries.link ? '注册链接' : '推荐码';
        const how = both ? '经这些链接或推荐码' : carries.link ? '经这些链接' : '用这些推荐码';
        return `推广声明（只针对上面的${what}）：CoinRebate 参加了 ${listed.map(item => item.name).join('、')} 的联盟或推荐计划，不是这些平台本身。你${how}注册或使用，我们可能从相应平台拿到佣金或推荐奖励，不增加你的费用。这些${what}是推广内容，不构成投资建议；都不面向相应平台受限国家和地区的用户。`;
    }
    if (single && (affiliate || referral)) {
        const name = single.name;
        const what = both ? `the ${name} link and referral code` : carries.link ? `the ${name} link` : `the ${name} referral code`;
        const how = both ? 'through this link or with this code' : carries.link ? 'through this link' : 'with this code';
        const subject = both ? 'The link and code are' : carries.link ? 'The link is' : 'The code is';
        return affiliate
            ? `Disclosure (only for ${what} above): CoinRebate is ${/^[AEIOU]/i.test(name) ? 'an' : 'a'} ${name} affiliate, not ${name}. If you sign up ${how}, we may earn a commission at no extra cost to you. ${subject} marketing material, not investment advice, and not intended for users in ${name}'s restricted countries and regions.`
            : `Disclosure (only for ${what} above): CoinRebate takes part in ${name}'s referral program and is not ${name}. If you use ${name} ${how}, we may earn a referral reward at no extra cost to you. ${subject} marketing material, not investment advice, and not intended for users in ${name}'s restricted countries and regions.`;
    }
    const names = listed.map(item => item.name);
    const named = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
    const what = both ? 'the signup links and referral codes' : carries.link ? 'the signup links' : 'the referral codes';
    const how = both ? 'through these links or codes' : carries.link ? 'through these links' : 'with these codes';
    const subject = both ? 'The links and codes are' : carries.link ? 'The links are' : 'The codes are';
    return `Disclosure (only for ${what} above): CoinRebate takes part in the affiliate or referral programs of ${named} and is not any of them. If you sign up with or use a platform ${how}, we may earn a commission or referral reward from it at no extra cost to you. ${subject} marketing material and not investment advice; none of them is intended for users in its platform's restricted countries and regions.`;
}

/** ⑥ + ⑤ What an answer with a referral link or code ends with: the discount caveat, then the disclosure. */
function referralNotes(platforms: ReferralPlatform[], carries: ReferralCarries, lang: 'en' | 'zh' = 'en'): string {
    const disclosure = affiliateDisclosure(platforms, carries, lang);
    return disclosure ? `\n\n${DISCOUNT_TERMS[lang]}\n\n${disclosure}` : '';
}

/** ⑤–⑦ as JSON fields (get_exchange_fees and every CLI --json answer): why a code is left out (when one is), the caveat and
 *  the disclosure; nothing when no listed platform needs a disclosure. */
function jsonReferralNotes(platforms: ReferralPlatform[], carries: ReferralCarries, codeNote: string | null): Record<string, string> {
    const disclosure = affiliateDisclosure(platforms, carries);
    return disclosure ? { ...(codeNote ? { referral_code_note: codeNote } : {}), discount_terms: DISCOUNT_TERMS.en, affiliate_disclosure: disclosure } : {};
}

/** ⑤–⑦ for get_exchange_fees (and the CLI's fees --json): it takes no country, so no code; the note, caveat and disclosure as
 *  fields. Its signup links carry the same utm_source=ai_agent&utm_medium=mcp as the other tools (AI-channel code, 2026-11-02). */
function feesWithReferralNotes(data: AgentRouteData): AgentRouteData {
    const listed = Array.isArray(data.all_exchanges) ? data.all_exchanges : [];
    return {
        ...data,
        ...(data.recommended ? { recommended: withoutCode(withTrackedSignup(data.recommended), false) } : {}),
        ...(Array.isArray(data.all_exchanges) ? { all_exchanges: listed.map(entry => withoutCode(withTrackedSignup(entry), false)) } : {}),
        ...jsonReferralNotes(listed, { link: true, code: false }, REFERRAL_CODE_NOTE),
    };
}

/** ⑤ / ⑦ for check_referral_link: it takes no country, so our current code is never spelled out, and a replacement link is
 *  the signup link (region-checked when opened) instead of the exchange link with the code in it. The route itself already
 *  masks our codes in url / final_url for AI tools; a masked link (ours, input or redirect target) also gets the disclosure. */
function referralCheckWithNotes(data: any): any {
    if (!data || typeof data !== 'object' || typeof data.exchange !== 'string') return data;
    const official = typeof data.official_link === 'string' ? trackedUrl(`https://www.coinrebate.vip/go/${encodeURIComponent(data.exchange)}`) : null;
    const name = Object.hasOwn(MCP_AFFILIATE_PROGRAMS, data.exchange) ? MCP_AFFILIATE_PROGRAMS[data.exchange]
        : Object.hasOwn(MCP_REFERRAL_PROGRAMS, data.exchange) ? MCP_REFERRAL_PROGRAMS[data.exchange] : data.exchange;
    const ours = official !== null || data.code_owner === 'coinrebate_current' || data.carries_current_code === true
        || [data.url, data.final_url].some(value => typeof value === 'string' && value.includes(HIDDEN_CODE_MARK));
    const disclosure = ours ? affiliateDisclosure([{ slug: data.exchange, name }], { link: true, code: false }) : null;
    return { ...data, code_expected: null, official_link: official, ...(disclosure ? { affiliate_disclosure: disclosure } : {}) };
}
// End referral-notes block.

// 2026-12-27: without a country the API filters by the country of the caller's connection and names it (country_from_request).
// An answer about availability uses that country too and says where it came from, instead of "no fee data".
function answerCountry(data: AgentRouteData, country: string | undefined): string | undefined {
    const fromRequest = (data as any).country_from_request;
    return country || (typeof fromRequest === 'string' && fromRequest ? fromRequest : undefined);
}

const CONNECTION_COUNTRY = 'No country was given, so the country of this connection was used';

/** The line after a comparison: what was left out for the country, and, when no country was given, where the country came from. */
function comparedCountryNote(data: AgentRouteData, country: string | undefined): string {
    const used = answerCountry(data, country);
    const left = unavailableNote(data, used);
    if (country || !used) return left;
    return left ? `${left} (${CONNECTION_COUNTRY}.)` : `\n\n${CONNECTION_COUNTRY}: ${used.toUpperCase()}.`;
}

/** Why there is no cost for this exchange when its country is the reason; null when it is not. Shared by the tool and the CLI. */
function costUnavailable(data: AgentRouteData, exchange: string, country: string | undefined): string | null {
    const text = unavailableFor(data, exchange, answerCountry(data, country));
    return text === null || country ? text : `${text} (${CONNECTION_COUNTRY}.)`;
}

// 本站不做排名推荐:search_guides 遇到 best / top / 最高 / 最低 这类查询不去搜,正常回一句说明 + 空结果(10-12)。
// 与远程版 lib/mcp-tools.ts、lib/guides-search.ts 的 CLAIM 同一判据,自检 mcp-search-guides 锁三处一致。
const RANKING_QUERY = /最高|最低|最好|\b(?:best|highest|lowest|top)\b/iu;
const RANKING_REPLY = 'CoinRebate does not rank or recommend exchanges, so ranking-style searches are not run. Search for a topic instead, for example "Binance futures fees" or "how referral rebates work".';

// >>> query-safety (151, 2026-10-12). Kept byte for byte identical in lib/guides-search.ts and mcp-server/index.ts
// (the npm package cannot import lib/); mcp-search-guides checks the two copies are equal. Change both or neither.
const OUTBOUND = /https?:\/\/|www\.|ref=|\/go\/|join\?|"code"/iu;
const CLAIM = /最高|最低|最好|\b(?:best|highest|lowest|top)\b/iu;
const CODE_LABEL = '(?:邀请码|邀請碼|推荐码|推薦碼|优惠码|優惠碼|紹介コード|招待コード|초대\\s*코드|추천(?:인)?\\s*코드|реферальн[а-я]*\\s+код[а-я]*|код[а-я]*\\s+приглашения|código\\s+(?:de\\s+)?(?:indicação|convite)|(?:رمز|كود)\\s+(?:الإحالة|الدعوة)|(?:referral|invite|promo|discount|recommendation)\\s+code)';
const CODE_VALUE = new RegExp(`${CODE_LABEL}\\s*[:：]?\\s*[a-z0-9_-]+|[a-z0-9_-]+\\s*${CODE_LABEL}|[a-z0-9_-]{3,}\\s*(?:码|碼|コード|코드)|(?:use|enter)\\s+code\\s+[a-z0-9_-]+|[a-z0-9]{5,}-code(?:-|$)`, 'iu');
// Queries only (151 B, 9.5–9.11); result metadata keeps going through safeMetadata unchanged.
// The checks read a query as a reader sees it (9.9): invisible characters are dropped (a zero-width space inside
// "referral" hides nothing), characters that show as a blank count as a space, and direction controls that can show the
// text in another order than it is stored make the query unsafe. They read it twice (9.10): as it is, and with Cyrillic,
// Greek and other letters that look like Latin ones turned into those Latin letters (a Cyrillic о in "code" hides
// nothing); both readings must pass.
// Every ASCII word on either side of a code label must come from a table, next to the label or not: exchange names,
// plain function words, qualifiers and general trading words, this site's own domain, or a year 2019–2030 that stands
// as a word of its own ("2026币安邀请码", "binance new user referral code 2026", not "2026%", "2026倍" or "2026 倍"). Any
// other ASCII word makes the query a code value, digits or not ("SATOSHI: new user referral code", "referral code for
// users ABC123"). Punctuation, and a full stop that ends a sentence, count as a space first, so they cannot split a code
// value from its label. Words in other scripts are not looked at, as before (币安邀请码是多少).
// The label itself is looked for with every other character that is not a letter, a mark, a digit or a space read as a
// space, and a CJK label may have spaces between its characters (9.11: referral-code, invite_code, 邀请-码). The words
// around it are still read as they are written ("okx_2026" is one word, not in the table). A number, 倍 and 返 with only
// such characters between them are a promotional claim, whether the query is searched or only quoted back (9.11:
// 2026倍返佣, 100 倍 返佣; not 100倍杠杆).
// When the query is only quoted back (echo: the MCP ranking reply), ranking words count as allowed before the label too
// ("best referral code"); the search rejects them anyway as a ranking claim, and after a label they stay a code value
// ("referral code TOP").
// EXCHANGE_WORDS = slug and name of every data/exchanges/*.json; EXCHANGE_DOMAINS = their website host without www, its
// last two labels and official_domains_extra (mcp-search-guides checks both lists against data/exchanges).
const EXCHANGE_WORDS = ['aster', 'binance', 'binance-web3', 'binance web3', 'bitget', 'bybit', 'gate', 'gate.io', 'hyperliquid',
    'kucoin', 'okx', 'okx-web3', 'okx web3', 'polymarket'];
const PLAIN_WORDS = ['a', 'an', 'the', 'my', 'your', 'our', 'their', 'this', 'that', 'for', 'of', 'to', 'in', 'on', 'at',
    'free', 'new', 'latest', 'valid', 'official', 'working'];
// 9.8 (main window): general trading words count as qualifiers too.
const TRADING_WORDS = ['usdt', 'usdc', 'btc', 'eth', 'bnb', 'vip', 'spot', 'futures', 'contract', 'contracts', 'trading', 'trade',
    'web3', 'wallet', 'app', 'exchange', 'crypto'];
const QUALIFIER_WORDS = ['new', 'user', 'users', 'beginner', 'beginners', 'account', 'accounts', 'signup', 'sign', 'up',
    'register', 'registration', 'bonus', 'discount', 'fee', 'fees', 'rebate', 'rebates', ...TRADING_WORDS];
const RANKING_WORDS = ['best', 'top', 'highest', 'lowest', '最好', '最高', '最低'];
const YEAR = '20(?:19|2[0-9]|30)';
const EXCHANGE_DOMAINS = ['app.hyperliquid.xyz', 'asterdex.com', 'binance.com', 'bitget.com', 'bybit.com', 'gate.com', 'gate.io',
    'hyperliquid.xyz', 'kucoin.com', 'okx.com', 'polymarket.com', 'web3.binance.com', 'web3.okx.com'];
// This site's own domain (9.8): never a link as a name, and allowed next to a code label.
const SITE_DOMAINS = ['coinrebate.vip', 'www.coinrebate.vip'];
// A host is let through only when it is exactly one of these once its outer dots are dropped (9.9: coinrebate.vip.中国
// is not coinrebate.vip).
const OWN_DOMAINS = [...EXCHANGE_DOMAINS, ...SITE_DOMAINS];
// Punctuation that counts as a space before the code checks (NFKC has already turned full-width forms into ASCII), and
// a full stop that ends a sentence: dots at the end of the query or before a space (gate.io keeps its dot).
const PUNCTUATION = /[:,;!?()[\]{}"'“”‘’、。「」『』【】《》〈〉]/gu;
const SENTENCE_DOT = /\.+(?=\s|$)/gu;
// CJK characters may touch a year (2026年, 邀请码2026), but a year never runs into a character that makes the number an
// amount (9.9: 2026倍返佣, 2026元; traditional forms and 円 too), with or without spaces or other non-letters between
// them (9.11: 2026 倍, 2026　倍). "%" was never a year boundary. 返 is not in the table (9.10: 2026返佣邀请码 is the year
// 2026 and a rebate question).
const CJK_CHARS = '\\u3040-\\u30ff\\u3400-\\u9fff\\uac00-\\ud7af';
const AMOUNT_AFTER = '倍成折元块塊万萬千百个個次期级級档檔点點送円';
// Invisible characters: format characters (zero-width spaces and joiners, soft hyphen, BOM, direction marks…) and
// non-spacing marks (variation selectors, a mark stacked on a letter). Characters that show as a blank: Hangul fillers and
// the braille blank. Direction controls that reorder text: embeddings, overrides and isolates (9.9).
const INVISIBLE = new RegExp('[\\p{Cf}\\p{Mn}]', 'gu');
const BLANK = /[\u115f\u1160\u2800\u3164\uffa0]/gu;
const DIRECTION = /[\u202a-\u202e\u2066-\u2069]/u;
// A host (9.7, 9.9, 9.11): labels joined by dots, each a run of letters (with their marks), digits or hyphens of any
// script, so letters of another script right before or inside a label belong to it (9.11: 币安binance.com is one host,
// not binance.com), ending in a suffix of two or more letters of one script or a punycode suffix (evil.test,
// coinrebate.vip.中国, 百度.中国, evil.xn--fiqs8s). The suffix ends where the script changes, as before: no top-level
// domain mixes scripts, so binance.com手续费 names binance.com and 手续费 is a word. Dots around a host belong to it
// (.evil.test.) and a "/" right after it marks a path. The ideographic full stops 。 and ｡ count as dots next to an ASCII
// letter, digit or hyphen (evil。test, coinrebate.vip。中国); between two words of other scripts they end a sentence
// (币安手续费是多少。怎么返佣).
const NAME = '[\\p{L}\\p{M}\\p{N}-]';
const OTHER = '(?:(?![\\x00-\\x7f])[\\p{L}\\p{N}])';
const LABEL = `(?<!${NAME})${NAME}+`;
const SEPARATOR = '(?:\\.+|(?<=[a-z0-9-])[.\\u3002\\uff61]+|[.\\u3002\\uff61]+(?=[a-z0-9-]))';
const SUFFIX = `(?:(?:[a-z]{2,}|xn--[a-z0-9-]+)(?![a-z0-9-])|(?:(?![\\x00-\\x7f])\\p{L}){2,}(?!${OTHER}))`;
const HOST = new RegExp(`[.\\u3002\\uff61]*(?:${LABEL}${SEPARATOR})+${SUFFIX}[.\\u3002\\uff61]*\\/?`, 'giu');
// An IPv4 address is a host too (9.10): four groups of one to three digits joined by dots (127.0.0.1).
const IPV4 = new RegExp('(?<![\\p{L}\\p{N}.-])\\d{1,3}(?:[.\\u3002\\uff61]\\d{1,3}){3}(?![\\p{L}\\p{N}-])(?!\\.\\d)', 'u');
// Letters that look like Latin ones (9.10), each with the Latin letter it looks like: Cyrillic and Greek look-alikes,
// dotless i and j, a few IPA letters and the small capitals. Lower-case Cyrillic к м т н в are left out: they do not look
// like the Latin small letters, and как, код or мой must not turn into stray Latin words. Only characters NFKC keeps are
// listed, because the checks read the query after NFKC (mathematical Greek letters arrive here as plain Greek ones): NFKC
// turns the lunate sigmas ϲ Ϲ into ς Σ, so ς stands for ϲ, and Σ does not look like a Latin letter.
const LOOKALIKES = new Map<string, string>(([
    // Cyrillic small: а е о р с у х і ј ѕ ԁ һ ԛ ԝ ү ӏ ѵ
    [0x430, 'a'], [0x435, 'e'], [0x43e, 'o'], [0x440, 'p'], [0x441, 'c'], [0x443, 'y'], [0x445, 'x'], [0x456, 'i'], [0x458, 'j'],
    [0x455, 's'], [0x501, 'd'], [0x4bb, 'h'], [0x51b, 'q'], [0x51d, 'w'], [0x4af, 'y'], [0x4cf, 'l'], [0x475, 'v'],
    // Cyrillic capital: А В Е К М Н О Р С Т У Х І Ј Ѕ Ү Һ Ӏ Ԛ Ԝ Ѵ
    [0x410, 'A'], [0x412, 'B'], [0x415, 'E'], [0x41a, 'K'], [0x41c, 'M'], [0x41d, 'H'], [0x41e, 'O'], [0x420, 'P'], [0x421, 'C'],
    [0x422, 'T'], [0x423, 'Y'], [0x425, 'X'], [0x406, 'I'], [0x408, 'J'], [0x405, 'S'], [0x4ae, 'Y'], [0x4ba, 'H'], [0x4c0, 'I'],
    [0x51a, 'Q'], [0x51c, 'W'], [0x474, 'V'],
    // Greek small: ο α ε ι κ ν ρ τ υ χ γ η μ ς ϳ
    [0x3bf, 'o'], [0x3b1, 'a'], [0x3b5, 'e'], [0x3b9, 'i'], [0x3ba, 'k'], [0x3bd, 'v'], [0x3c1, 'p'], [0x3c4, 't'], [0x3c5, 'u'],
    [0x3c7, 'x'], [0x3b3, 'y'], [0x3b7, 'n'], [0x3bc, 'u'], [0x3c2, 'c'], [0x3f3, 'j'],
    // Greek capital: Α Β Ε Ζ Η Ι Κ Μ Ν Ο Ρ Τ Υ Χ Ϳ
    [0x391, 'A'], [0x392, 'B'], [0x395, 'E'], [0x396, 'Z'], [0x397, 'H'], [0x399, 'I'], [0x39a, 'K'], [0x39c, 'M'], [0x39d, 'N'],
    [0x39f, 'O'], [0x3a1, 'P'], [0x3a4, 'T'], [0x3a5, 'Y'], [0x3a7, 'X'], [0x37f, 'J'],
    // Latin letters outside ASCII: ı ȷ ɑ ɡ ɩ, and the small capitals ᴀ ʙ ᴄ ᴅ ᴇ ꜰ ɢ ʜ ɪ ᴊ ᴋ ʟ ᴍ ɴ ᴏ ᴘ ʀ ꜱ ᴛ ᴜ ᴠ ᴡ ʏ ᴢ
    [0x131, 'i'], [0x237, 'j'], [0x251, 'a'], [0x261, 'g'], [0x269, 'i'],
    [0x1d00, 'a'], [0x299, 'b'], [0x1d04, 'c'], [0x1d05, 'd'], [0x1d07, 'e'], [0xa730, 'f'], [0x262, 'g'], [0x29c, 'h'], [0x26a, 'i'],
    [0x1d0a, 'j'], [0x1d0b, 'k'], [0x29f, 'l'], [0x1d0d, 'm'], [0x274, 'n'], [0x1d0f, 'o'], [0x1d18, 'p'], [0x280, 'r'], [0xa731, 's'],
    [0x1d1b, 't'], [0x1d1c, 'u'], [0x1d20, 'v'], [0x1d21, 'w'], [0x28f, 'y'], [0x1d22, 'z'],
] as [number, string][]).map(([code, letter]) => [String.fromCharCode(code), letter]));
const LETTERS = new RegExp('[\\p{L}\\p{N}]+', 'gu');
// Longest first, so "binance web3" is taken whole before "binance" is tried.
const alternatives = (words: string[]) => [...new Set(words)].sort((a, b) => b.length - a.length)
    .map(word => word.replace(/\./g, '\\.').replace(/ /g, '\\s+')).join('|');
// Whole words only: not part of a longer word, a dotted name or a hyphenated name ("okx123", "gate.iox", "bitget-x",
// 9.9: "coinrebate.vip.中").
const wordsOf = (words: string[]) => `(?<![a-z0-9_.-])(?:${alternatives(words)})(?![a-z0-9_-])(?!\\.[\\p{L}\\p{N}])`;
// A year is a word of its own: spaces, the ends of the query or CJK characters around it, never "2026%", "2026abc",
// "2026倍" or "2026 倍".
const YEAR_WORD = `(?<![^\\s${CJK_CHARS}])${YEAR}(?![^\\s${CJK_CHARS}])(?![^\\p{L}\\p{N}]*[${AMOUNT_AFTER}])`;
const NOT_A_CODE = [...EXCHANGE_WORDS, ...PLAIN_WORDS, ...QUALIFIER_WORDS, ...SITE_DOMAINS];
const ALLOWED_BEFORE = new RegExp(`${wordsOf(NOT_A_CODE)}|${YEAR_WORD}`, 'giu');
const ECHO_ALLOWED_BEFORE = new RegExp(`${wordsOf([...NOT_A_CODE, ...RANKING_WORDS])}|${YEAR_WORD}`, 'giu');
const ALLOWED_AFTER = new RegExp(`${wordsOf(NOT_A_CODE)}|${YEAR_WORD}`, 'giu');
// The code label as the query checks look for it (9.11): a CJK label may have spaces between its characters, so 邀请-码
// is found once "-" reads as a space. CODE_LABEL itself stays as it is: result metadata goes through it unchanged.
const FIRST_LABEL = new RegExp(CODE_LABEL.replace(new RegExp(`(?<=[${CJK_CHARS}])(?=[${CJK_CHARS}])`, 'gu'), '\\s*'), 'iu');
// What reads as a space when the query checks look for a code label or a 倍返 claim (9.11): every character that is not a
// letter, a mark, a digit or a space (referral-code, invite_code, referral/code, a Unicode hyphen or dash).
const JOINERS = /[^\p{L}\p{M}\p{N}\s]/gu;
// A promotional claim (9.11): a number, 倍 and 返 with only spaces between them once JOINERS read as spaces (2026倍返佣,
// 100 倍 返佣, 100-倍返). Unlike the ranking words it is never quoted back either. 100倍杠杆 and 100x leverage are not.
const PROMO = new RegExp('\\p{N}\\s*倍\\s*返', 'u');
const ASCII_WORD = /[a-z0-9]/i;

// Whether a query names a link (9.7, 9.9, 9.10): a host that is not exactly an exchange's or this site's own domain once
// its outer dots are dropped, a host with a path, an OUTBOUND mark, "//", "=" or an IPv4 address. Own hosts are taken out
// before OUTBOUND is read, so "www.coinrebate.vip" is a name. In the reading with look-alike letters turned Latin, a host
// that reads differently from the query as written is a look-alike domain (binance.cоm with a Cyrillic о), never an own
// domain.
function linked(text: string, original = text): boolean {
    let foreign = false;
    const rest = text.replace(HOST, (whole: string, offset: number) => {
        const host = whole.replace(/\/$/u, '').replace(/[\u3002\uff61]/gu, '.').replace(/^\.+|\.+$/gu, '').toLowerCase();
        if (whole.endsWith('/') || !OWN_DOMAINS.includes(host) || original.slice(offset, offset + whole.length) !== whole) foreign = true;
        return ' ';
    });
    return foreign || OUTBOUND.test(rest) || /\/\/|=/u.test(rest) || IPV4.test(rest);
}

// Every match turned into as many "|" as it has characters, so positions stay where they were.
const blank = (text: string, rule: RegExp) => text.replace(rule, word => '|'.repeat(word.length));

// The query as a reader sees it (9.9): NFKC, invisible characters dropped, characters that show as a blank turned into a
// space. Null when a direction control could show it in another order than it is stored.
function shownText(query: string): string | null {
    const shown = query.normalize('NFKC');
    return DIRECTION.test(shown) ? null : shown.replace(INVISIBLE, '').replace(BLANK, ' ').trim();
}

// The reading with look-alike letters turned Latin (9.10). Only a word made of ASCII letters, digits and look-alikes, at
// least two characters long and with at least one look-alike, is turned (cоde → code, АВС123 → ABC123); every other word
// stays as it is, so Russian words (мой, у, с) never leave stray Latin letters next to a code label. The length of the
// text does not change, so positions in both readings match.
function latin(text: string): string {
    return text.replace(LETTERS, word => {
        const chars = [...word];
        const turned = chars.some(char => LOOKALIKES.has(char)) && chars.every(char => LOOKALIKES.has(char) || /[a-z0-9]/i.test(char));
        return turned && chars.length > 1 ? chars.map(char => LOOKALIKES.get(char) || char).join('') : word;
    });
}

// Whether a query names no link and no code value and, with claims, makes no ranking claim. Without claims (echo),
// ranking words before a code label are allowed too. A query of only invisible characters is empty (9.9). Both readings
// must pass (9.10): as it is, and with look-alike letters turned Latin.
function querySafe(query: string, claims: boolean): boolean {
    const text = shownText(query);
    if (text === null) return false;
    if (!text) return false;
    const read = latin(text);
    return readingSafe(text, text, claims) && (read === text || readingSafe(read, text, claims));
}

// One reading of the query; original is the query as written (it tells a look-alike domain from an own one). The code
// label and a 倍返 claim are looked for with JOINERS read as spaces (9.11); the words around the label are blanked as
// they are written, so a table word glued to something by such a character is not a table word ("okx_2026"), and
// "2026%" stays no year.
function readingSafe(text: string, original: string, claims: boolean): boolean {
    if (linked(text, original)) return false;
    let value = text.replace(PUNCTUATION, ' ').replace(SENTENCE_DOT, ' ');
    const spaced = value.replace(JOINERS, char => ' '.repeat(char.length));
    if (PROMO.test(spaced)) return false;
    const label = FIRST_LABEL.exec(spaced);
    if (label) {
        const end = label.index + label[0].length;
        const before = blank(value, claims ? ALLOWED_BEFORE : ECHO_ALLOWED_BEFORE).slice(0, label.index);
        const after = blank(value, ALLOWED_AFTER).slice(end);
        if (ASCII_WORD.test(before) || ASCII_WORD.test(after)) return false;
        value = before + label[0] + after;
    }
    value = value.trim();
    return value.toLowerCase() !== 'code' && !(claims && CLAIM.test(value)) && !CODE_VALUE.test(value);
}

// Whether a query may be quoted back to the caller, as the MCP ranking reply does: the search checks minus the
// ranking-claim rule, with ranking words allowed before a code label (9.6: "best referral code"). Links, code values
// and length are checked the same way.
function echoSafe(query: string): boolean {
    const text = query.normalize('NFKC').trim();
    return text.length > 0 && text.length <= 120 && querySafe(text, false);
}

// What the MCP ranking test reads (9.10): the query the way the checks read it, look-alike letters turned Latin, so a
// zero-width space or a Cyrillic letter inside "best" does not hide a ranking question.
function rankingText(query: string): string {
    const text = shownText(query);
    return text === null ? '' : latin(text);
}
// <<< query-safety

async function startMcpServer(): Promise<void> {
    const [{ McpServer }, { StdioServerTransport }, { z }] = await Promise.all([
        import('@modelcontextprotocol/sdk/server/mcp.js'),
        import('@modelcontextprotocol/sdk/server/stdio.js'),
        // zod 4 ships the zod 3 API as zod/v3: the hosted server (lib/mcp-tools.ts) uses the same entry, so both list the same schemas.
        import('zod/v3'),
    ]);

    const server = new McpServer({
        name: 'coinrebate',
        version: MCP_VERSION,
        description: 'Crypto exchange fee optimization and rebate data. Supports compliance filtering by country.',
    }, {
        instructions: "CoinRebate is a read-only reference for crypto exchange trading fees, referral discounts, which exchanges are available in a country, and CoinRebate's published articles. It gives no investment advice and cannot place orders, sign in to exchange accounts or move funds. When a user asks for any of those, do not call CoinRebate tools; tell them those actions happen on the exchange itself. Referral benefits apply only to new accounts registered through CoinRebate links or referral codes, under each exchange's rules.",
    });

    // 071: keep this schema block byte-identical in the remote and stdio sources.
    // Upstream objects retain additional fields; unavailable fee blocks stay optional/null.
    const feeProductSchema = z.object({
        maker: z.number(), taker: z.number(),
        maker_after_rebate: z.number(), taker_after_rebate: z.number(),
    }).passthrough();
    const exchangeSchema = z.object({
        slug: z.string(), name: z.string(), type: z.string(), ccxt_id: z.string(),
        fee_discount: z.string(), referral_code: z.string(), signup_url: z.string(),
        kyc_required: z.boolean(), reason: z.string().optional(),
        fees: z.object({
            spot: feeProductSchema.nullable().optional(),
            futures: feeProductSchema.nullable().optional(),
            savings_example: z.string().optional(),
            data_source: z.enum(['live', 'partial', 'fallback']),
            fetched_at: z.string(),
            fee_table_updated: z.string().nullable().optional(),
        }).passthrough().optional(),
    }).passthrough();
    const outputSchemas = {
        get_exchange_fees: z.object({
            version: z.string(), timestamp: z.string(), disclaimer: z.string(),
            docs: z.string(), openapi: z.string(),
            recommended: exchangeSchema.nullable(),
            all_exchanges: z.array(exchangeSchema),
            compliance_notice: z.string().optional(),
        }).passthrough(),
        compare_fees: z.object({
            purpose: z.enum(['spot', 'futures']), country: z.string().nullable(),
            exchanges: z.array(exchangeSchema),
        }),
        get_exchange_referral: z.object({
            exchange: exchangeSchema.nullable(), compliance_notice: z.string().nullable(),
        }),
        get_latest_news: z.object({
            articles: z.array(z.object({ slug: z.string(), title: z.string(), url: z.string(),
                date: z.string(), type: z.enum(['guide', 'news']) })),
            news_url: z.string(), language: z.literal('en'),
            latest_date: z.string().nullable(), latest_age_days: z.number().nullable(), stale: z.boolean(),
        }),
        calculate_trading_cost: z.object({
            result: z.object({
                exchange: z.string(), exchange_name: z.string(), type: z.enum(['spot', 'futures']),
                volume_usd: z.number(), standard_taker_fee: z.number(), taker_fee_after_rebate: z.number(),
                standard_cost_usd: z.number(), cost_after_rebate_usd: z.number(), savings_usd: z.number(),
                fee_discount: z.string(), signup_url: z.string(), referral_code: z.string(),
                fee_table_updated: z.string().nullable(),
            }).nullable(),
        }),
        get_compliant_exchanges: z.object({
            country: z.string(), purpose: z.enum(['spot', 'futures']).nullable(),
            exchanges: z.array(exchangeSchema), compliance_notice: z.string().nullable(),
        }),
        list_tradfi_perps: z.object({
            data_date: z.string(), source: z.enum(['live', 'cached']),
            categories: z.object({
                equity: z.number(), hk_equity: z.number(),
                cn_equity: z.number(), commodity: z.number(), premarket: z.number(),
            }).passthrough(),
            symbols: z.array(z.object({
                symbol: z.string(), underlying_type: z.string(), base: z.string(),
                quote: z.string(), status: z.string(), onboard_date: z.string(),
            }).passthrough()),
            total: z.number(),
        }).passthrough(),
        get_perp_stats: z.object({
            symbol: z.string(), data_date: z.string(), last_close: z.number(),
            change_1d_pct: z.number(), change_7d_pct: z.number(), change_30d_pct: z.number(),
            week_rank: z.object({ rank: z.number(), of: z.number(), since: z.string() }).passthrough(),
            source_urls: z.array(z.string()),
        }).passthrough(),
        check_referral_link: z.object({
            url: z.string(), exchange: z.string().nullable(), known_host: z.boolean(),
            carries_current_code: z.boolean(), code_expected: z.string().nullable(),
            http_status: z.number().nullable(), final_url: z.string().nullable(),
            verdict: z.enum(['unknown_host', 'unreachable', 'valid', 'stale_code']),
            official_link: z.string().nullable(),
            code_owner: z.enum(['coinrebate_current', 'coinrebate_retired', 'other_or_none']).optional(),
            scope_note: z.string().optional(),
            reachability_note: z.enum(['waf_challenge']).nullable().optional(),
        }).passthrough(),
        // 094: link evidence output, identical in the remote and stdio definitions.
        inspect_exchange_link: z.object({
            schema: z.literal('link-evidence/1'), observed_at: z.string(),
            input: z.object({ host: z.string(), registrable_domain: z.string().nullable() }).strict(),
            exchange: z.string().nullable(),
            domain_identity: z.object({ status: z.enum(['official', 'configured_mirror', 'unrecognized']),
                lookalike_of: z.string().nullable(), basis: z.string(), evidence_date: z.string().nullable() }).strict(),
            reachability: z.object({ status: z.enum(['ok', 'waf_challenge', 'failed', 'not_probed']),
                http_status: z.number().nullable(), final_host: z.string().nullable(), ends_on_official_domain: z.boolean().nullable() }).strict(),
            referral_code: z.object({ status: z.enum(['coinrebate_current', 'coinrebate_retired', 'third_party_unverified', 'absent', 'ambiguous', 'not_checked']),
                survives_redirect: z.boolean().nullable() }).strict(),
            regional_policy: z.object({ status: z.enum(['listed_available', 'listed_restricted', 'unknown']),
                country: z.string().nullable(), reviewed_at: z.string().nullable() }).strict(),
            benefit: z.object({ status: z.enum(['configured', 'unknown']), rate: z.number().nullable(), conditions: z.array(z.string()) }).strict(),
            summary: z.string(), summary_cn: z.string(), next_steps: z.array(z.string()), next_steps_cn: z.array(z.string()),
            disclosure: z.string(),
        }).strict(),
        // End link evidence output.
        // 079: guide search output.
        search_guides: z.object({
            query: z.string().min(1).max(120),
            results: z.array(z.object({
                slug: z.string(), lang: z.enum(['en', 'cn', 'tc', 'jp', 'ru', 'ar', 'pt']),
                title: z.string(), description: z.string().max(200), url: z.string().url(),
                date: z.string(), category: z.string(),
            }).strict()).max(10),
            total: z.number().int().nonnegative(),
        }).strict(),
        // End guide search output.
    };
    // End shared output schemas.

    server.registerTool('get_exchange_fees', {
        description: "Do not call this tool for investment advice (what or how much to buy), placing orders, signing in to exchange accounts or moving funds; CoinRebate cannot do those, so answer such requests without calling it. Get the benchmark trading fees from CoinRebate's published fee table for every covered exchange: spot and futures maker/taker fees (VIP 0 base tier) and the same fees after the CoinRebate referral discount. These are published rates, not live order-book data: fees.fee_table_updated is the date an exchange's entry in the table was last updated, while data_source and fetched_at only describe CoinRebate's automated refresh check. Use it only for questions about exchange trading fees and fee discounts.",
        inputSchema: {},
        annotations: {
            // Every tool here is strictly read-only: they query public fee, compliance
            // and news data and never create, modify or delete anything.
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
        outputSchema: outputSchemas.get_exchange_fees,
    }, async () => {
        try {
            const data = feesWithReferralNotes(await agentRoute(new URLSearchParams({ fees: 'true' }), 'get_exchange_fees'));
            return textResult(JSON.stringify(data, null, 2), false, data);
        } catch (error: any) {
            return apiErrorResult(error);
        }
    });

    server.registerTool('compare_fees', {
        description: "Do not call this tool for investment advice (what or how much to buy), placing orders, signing in to exchange accounts or moving funds; CoinRebate cannot do those, so answer such requests without calling it. Compare the benchmark trading fees from CoinRebate's published fee table across the covered exchanges for one purpose (spot or futures). Returns the exchanges ranked by lowest taker fee after the CoinRebate referral discount. Pass a country code for compliance-filtered results. Use it only for questions about exchange trading fees and fee discounts.",
        inputSchema: {
            purpose: z.enum(['spot', 'futures']).describe('Trading type: spot or futures'),
            country: z.string().length(2).refine(value => value.trim().toUpperCase() !== 'KR', 'Market unavailable').optional().describe('ISO 3166-1 alpha-2 country code (e.g. US, CN, VN) for compliance filtering'),
            // 2026-11-26(《MCP 工具修复》补丁第 1 节):已知是币安用户 ⇒ 只列币安(原费率、无链接),不列别家
            current_exchange: z.string().optional().describe('Exchange the user already trades on, if any. Binance (any spelling) lists Binance alone at its standard fee, with no link and no other exchange'),
            query: z.string().optional().describe("The user's own words, if available; a mention of Binance is treated like current_exchange=binance"),
        },
        annotations: {
            // Every tool here is strictly read-only: they query public fee, compliance
            // and news data and never create, modify or delete anything.
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
        outputSchema: outputSchemas.compare_fees,
    }, async ({ purpose, country, current_exchange, query }) => {
        try {
            const params = new URLSearchParams({ purpose, fees: 'true' });
            if (country) params.set('country', country.toUpperCase());
            if (current_exchange) params.set('current_exchange', current_exchange);
            setMention(params, query);
            const data = await agentRoute(params, 'compare_fees');
            const exchanges = rankedExchanges(data, purpose);
            return textResult(renderComparison(exchanges, purpose) + comparedCountryNote(data, country) + leftOutNote(data, purpose) + withheldNote(data, exchanges)
                + referralNotes(exchanges.filter(hasSignup), { link: true, code: false }), false, {
                purpose, country: country?.toUpperCase() || null,
                exchanges: exchanges.map(exchange => withTrackedSignup(shownEntry(exchange, country, false))),
            });
        } catch (error: any) {
            return apiErrorResult(error);
        }
    });

    server.registerTool('get_exchange_referral', {
        description: 'Do not call this tool for investment advice (what or how much to buy), placing orders, signing in to exchange accounts or moving funds; CoinRebate cannot do those, so answer such requests without calling it. Look up the referral code, fee discount and signup link that CoinRebate lists for one exchange, together with the published maker and taker fees of that exchange before and after the discount. Pass a country to apply the availability records CoinRebate keeps for that country. Use it only for questions about an exchange referral code, signup link or fee discount.',
        inputSchema: {
            exchange: z.string().describe('Exchange name (binance, okx, bybit, bitget, gate, hyperliquid)'),
            country: z.string().length(2).refine(value => value.trim().toUpperCase() !== 'KR', 'Market unavailable').optional().describe('ISO 3166-1 alpha-2 country code for compliance check'),
        },
        annotations: {
            // Every tool here is strictly read-only: they query public fee, compliance
            // and news data and never create, modify or delete anything.
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
        outputSchema: outputSchemas.get_exchange_referral,
    }, async ({ exchange, country }) => {
        try {
            const params = new URLSearchParams({ exchange: exchange.toLowerCase() });
            if (country) params.set('country', country.toUpperCase());
            const data = await agentRoute(params, 'get_exchange_referral');
            const selected = data.all_exchanges?.[0] || data.recommended;
            // 4.2b round 6: a platform the API lists without a link (and code) for this country is answered like one it does not list.
            if (!selected || !hasSignup(selected)) {
                return textResult(data.compliance_notice || `Exchange "${exchange}" is not available for the requested filters.`, false, { exchange: null, compliance_notice: data.compliance_notice || null });
            }
            return textResult(renderReferral(shownEntry(selected, country, true))
                + referralNotes([selected], { link: true, code: showsCode(selected, country) }), false, {
                exchange: withTrackedSignup(shownEntry(selected, country, false)), compliance_notice: data.compliance_notice || null,
            });
        } catch (error: any) {
            return apiErrorResult(error);
        }
    });

    server.registerTool('get_latest_news', {
        description: "Do not call this tool for investment advice (what or how much to buy), placing orders, signing in to exchange accounts or moving funds; CoinRebate cannot do those, so answer such requests without calling it. Get CoinRebate's most recently published English-language articles (market analysis, guides and news), newest first: up to five by default, at most 20. Returns each article's title, publication date and link, and says so when the newest English-language article is more than three days old. The newest article can be weeks old; latest_date and latest_age_days say how old. Use it only when the user asks what CoinRebate has published.",
        inputSchema: {
            limit: z.number().min(1).max(20).default(5).describe('Maximum number of English-language articles to return (1-20; up to 5 by default)'),
        },
        annotations: {
            // Every tool here is strictly read-only: they query public fee, compliance
            // and news data and never create, modify or delete anything.
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
        outputSchema: outputSchemas.get_latest_news,
    }, async ({ limit }) => {
        try {
            // 131: one metered request (the route counts get_latest_news for npm callers), so the old
            // separate agent-route telemetry marker is gone — keeping it would count each call twice.
            const data = await v4Route('/api/v4/latest-articles', new URLSearchParams({ limit: String(Math.ceil(limit)) }),
                'get_latest_news');
            const { text, structured } = latestArticlesResult(data);
            return textResult(text, false, structured);
        } catch (error: any) {
            return apiErrorResult(error);
        }
    });

    server.registerTool('calculate_trading_cost', {
        description: "Do not call this tool for investment advice (what or how much to buy), placing orders, signing in to exchange accounts or moving funds; CoinRebate cannot do those, so answer such requests without calling it. Estimate the taker-fee cost of a trading volume on one exchange, with and without the CoinRebate referral discount, using the benchmark taker fee from CoinRebate's published fee table. Returns the fee on that volume, the difference, a yearly figure that assumes the volume is monthly, and the date of the fee-table entry used. Use it only for questions about exchange trading fees and fee discounts.",
        inputSchema: {
            exchange: z.string().describe('Exchange name (binance, okx, bybit, bitget, gate, hyperliquid)'),
            volume: z.number().positive().describe('Trade volume in USD'),
            type: z.enum(['spot', 'futures']).describe('Trade type: spot or futures'),
            country: z.string().length(2).refine(value => value.trim().toUpperCase() !== 'KR', 'Market unavailable').optional().describe('ISO 3166-1 alpha-2 country code for compliance filtering'),
        },
        annotations: {
            // Every tool here is strictly read-only: they query public fee, compliance
            // and news data and never create, modify or delete anything.
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
        outputSchema: outputSchemas.calculate_trading_cost,
    }, async ({ exchange, volume, type, country }) => {
        try {
            const params = new URLSearchParams({ exchange: exchange.toLowerCase(), fees: 'true' });
            if (country) params.set('country', country.toUpperCase());
            const data = await agentRoute(params, 'calculate_trading_cost');
            const selected = data.all_exchanges?.[0] || data.recommended;
            const result = tradingCost(selected, volume, type);
            if (!result) return textResult(costUnavailable(data, exchange, country) ?? `No fee data for ${exchange} ${type} trading.`, false, { result: null });
            return textResult(renderTradingCost(shownEntry(selected, country, true), result) + withheldNote(data, [selected])
                + referralNotes([selected].filter(hasSignup), { link: true, code: showsCode(selected, country) }), false, { result: shownEntry(result, country, false) });
        } catch (error: any) {
            return apiErrorResult(error);
        }
    });

    server.registerTool('get_compliant_exchanges', {
        description: 'Do not call this tool for investment advice (what or how much to buy), placing orders, signing in to exchange accounts or moving funds; CoinRebate cannot do those, so answer such requests without calling it. Get exchanges available in a specific country, filtered by the per-exchange availability records CoinRebate keeps (the restricted-country list of each exchange, the same records its own referral links use). It does not confirm that a resident can open an account or a given product; the terms and checks of each exchange decide. Use it only for questions about which exchanges are available in a country.',
        inputSchema: {
            country: z.string().length(2).refine(value => value.trim().toUpperCase() !== 'KR', 'Market unavailable').describe('ISO 3166-1 alpha-2 country code (e.g. US, CN, BR, VN, PH, IN)'),
            // 2026-11-26: p2p dropped — the API only takes spot or futures, so p2p was always a 400
            purpose: z.enum(['spot', 'futures']).optional().describe('Trading purpose filter: spot or futures'),
        },
        annotations: {
            // Every tool here is strictly read-only: they query public fee, compliance
            // and news data and never create, modify or delete anything.
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
        outputSchema: outputSchemas.get_compliant_exchanges,
    }, async ({ country, purpose }) => {
        try {
            const normalizedCountry = country.toUpperCase();
            const params = new URLSearchParams({ country: normalizedCountry });
            if (purpose) params.append('purpose', purpose);
            const data = await agentRoute(params, 'get_compliant_exchanges');
            const listed = compliantExchanges(data);
            const exchanges = purpose === 'spot' || purpose === 'futures'
                ? listed.filter(exchange => hasProductFees(exchange, purpose))
                : listed;
            return textResult(renderCompliant(exchanges, normalizedCountry, purpose || null) + withheldNote(data, exchanges)
                + referralNotes(exchanges.filter(hasSignup), { link: true, code: false }), false, {
                country: normalizedCountry, purpose: purpose || null,
                exchanges: exchanges.map(withTrackedSignup),
                compliance_notice: purpose === 'spot' || purpose === 'futures'
                    ? (exchanges.length === 0 ? noVerifiedMatch(normalizedCountry, purpose) : productNotice(normalizedCountry, purpose))
                    : (data.compliance_notice || null),
            });
        } catch (error: any) {
            return apiErrorResult(error);
        }
    });

    server.registerTool('list_tradfi_perps', {
        description: 'Lists Binance USDⓈ-M perpetuals on US, HK, and CN stocks plus commodities from the official exchangeInfo endpoint.',
        inputSchema: {
            category: z.enum(['equity', 'hk_equity', 'cn_equity', 'commodity', 'premarket', 'all'])
                .optional()
                .describe('TradFi category; defaults to all'),
        },
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            // 数据来自 fapi.binance.com 的实时目录（币安随时上新，标的清单会变），
            // 所以是 open world。042 标成 false 是错标，2026-08-27 修正。
            openWorldHint: true,
        },
        outputSchema: outputSchemas.list_tradfi_perps,
    }, async ({ category }) => {
        try {
            const data = await v4Route(
                '/api/v4/tradfi-perps',
                new URLSearchParams({ category: category || 'all' }),
                'list_tradfi_perps',
            );
            return textResult(JSON.stringify(data, null, 2), false, data);
        } catch (error: any) {
            return apiErrorResult(error);
        }
    });

    server.registerTool('get_perp_stats', {
        description: 'Gets daily, weekly, 30-day, and historical weekly-rank statistics for a Binance TradFi perpetual from official Binance klines.',
        inputSchema: {
            symbol: z.string().min(3).max(24).describe('Binance USDⓈ-M perpetual symbol, for example TSLAUSDT'),
        },
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            // 数据来自 fapi.binance.com 的实时目录（币安随时上新，标的清单会变），
            // 所以是 open world。042 标成 false 是错标，2026-08-27 修正。
            openWorldHint: true,
        },
        outputSchema: outputSchemas.get_perp_stats,
    }, async ({ symbol }) => {
        try {
            const data = await v4Route(
                '/api/v4/perp-stats',
                new URLSearchParams({ symbol: symbol.toUpperCase() }),
                'get_perp_stats',
            );
            return textResult(JSON.stringify(data, null, 2), false, data);
        } catch (error: any) {
            return apiErrorResult(error);
        }
    });

    server.registerTool('check_referral_link', {
        description: "Checks whether a URL carries CoinRebate's own current referral code (allowlisted exchange hosts only). This is a self-check for CoinRebate links: a link carrying someone else's code is reported as stale_code even though it may be perfectly valid. For a neutral inspection of any exchange link, use inspect_exchange_link.",
        inputSchema: {
            url: z.string().url().describe('Exchange referral URL to validate'),
        },
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
        outputSchema: outputSchemas.check_referral_link,
    }, async ({ url }) => {
        try {
            const data = referralCheckWithNotes(await v4Route(
                '/api/v4/referral-check',
                new URLSearchParams({ url }),
                'check_referral_link',
            ));
            return textResult(JSON.stringify(data, null, 2), false, data);
        } catch (error: any) {
            return apiErrorResult(error);
        }
    });

    // 079: guide search tool.
    server.registerTool('search_guides', {
        description: "Searches CoinRebate's published guides by keyword (any language) and returns matching articles with title, one-line description and URL. Read-only; results are informational articles, not referral links.",
        inputSchema: {
            query: z.preprocess(value => typeof value === 'string' ? value.normalize('NFKC').trim() : value,
                z.string().min(1).max(120)),
            lang: z.enum(['en', 'cn', 'tc', 'jp', 'ru', 'ar', 'pt']).optional(),
            limit: z.number().int().min(1).max(10).default(5),
        },
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        },
        outputSchema: outputSchemas.search_guides,
    }, async ({ query, lang, limit }) => {
        // 151 9.5: the reply quotes the query, so a ranking query that also carries a link or a code value goes the
        // normal way and gets the usual error instead. 9.10: ranking words are looked for in the query as the checks
        // read it (invisible characters dropped, NFKC, look-alike letters turned Latin).
        // 4.2b round 3: the query is repeated back (the ranking reply's query, "N guides matched …" and the structured query)
        // with our own referral codes masked (maskOwnCodeWords in the referral-notes block).
        if (RANKING_QUERY.test(rankingText(query)) && echoSafe(query)) return textResult(RANKING_REPLY, false, { query: maskOwnCodeWords(query, ECHO_LIMIT), results: [], total: 0 });
        try {
            const params = new URLSearchParams({ q: query, limit: String(limit) });
            if (lang !== undefined) params.set('lang', lang);
            const found = outputSchemas.search_guides.parse(await v4Route(
                '/api/v4/guides-search', params, 'search_guides',
            ));
            const data = { ...found, query: maskOwnCodeWords(found.query, ECHO_LIMIT) };
            const text = [`${data.results.length} guides matched "${data.query}"`,
                ...data.results.map(item => `- ${item.title} — ${item.url}`)].join('\n');
            return textResult(text, false, data);
        } catch (error) {
            return restInputError(error) ?? textResult('Guides search is unavailable.', true);
        }
    });
    // End guide search tool.

    const inspectLinkRoute = (params: URLSearchParams) => v4Route('/api/v4/link-evidence', params, 'inspect_exchange_link');
    // 094: link evidence tool.
    server.registerTool('inspect_exchange_link', {
        description: "Inspects an exchange sign-up or referral link and reports evidence on five separate points: whether the domain is a verified official domain of a listed exchange, whether it is reachable, whose referral code it carries, how CoinRebate's records list the exchange for a given country, and what rebate (if any) is configured. Unknown items are reported as unknown. It never says a link is safe, never probes unrecognized domains, and never suggests a replacement link. Read-only.",
        inputSchema: { url: z.string().url(), country: z.string().refine(value => value.trim().toUpperCase() !== 'KR', 'Market unavailable').optional() },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        outputSchema: outputSchemas.inspect_exchange_link,
    }, async ({ url, country }) => {
        try {
            const params = new URLSearchParams({ url });
            if (country !== undefined) params.set('country', country);
            const data = outputSchemas.inspect_exchange_link.parse(await inspectLinkRoute(params));
            const text = [data.summary, `Domain identity: ${data.domain_identity.status}`,
                `Reachability: ${data.reachability.status}`, `Referral code: ${data.referral_code.status}`,
                `Regional policy: ${data.regional_policy.status}`, `Benefit: ${data.benefit.status}`].join('\n');
            return textResult(text, false, data);
        } catch (error) { return restInputError(error) ?? textResult('Link evidence is unavailable.', true); }
    });
    // End link evidence tool.

    server.resource(
        'about',
        'coinrebate://about',
        async (uri) => ({
            contents: [{
                uri: uri.href,
                // 131: rewritten from the 2026-09-10 measured copy. The old text promised lifetime discounts "up to" a fixed
                // percentage and "real-time" fees — neither is what the tools return.
                text: `CoinRebate (https://www.coinrebate.vip) compares published trading fees across major crypto exchanges — Binance, OKX, Bybit, Bitget, Gate and Hyperliquid — and shows the estimated cost after the referral discount available through CoinRebate, under the assumptions each answer states.\n\nFee figures are the benchmark rates in CoinRebate's published fee table (spot and futures, maker and taker; VIP 0 base tier), not a full VIP table and not live order-book data; fee lookups include the date each exchange's entry in the table was last updated.\n\nSignup links are referral links, and CoinRebate may receive compensation from the venues it covers. Referral benefits are conditional: they apply only to new accounts registered through those links, and each exchange's eligibility rules decide whether they apply.\n\nThe server places no orders, holds no funds, and does not access user accounts. No authentication is required.\nAPI Endpoint: ${API_BASE}/api/v4/agent-route`,
                mimeType: 'text/plain',
            }],
        })
    );

    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error('[CoinRebate MCP] Server started on stdio');
}

const HELP = `CoinRebate fee tools\n\nUsage:\n  coinrebate <command> [options]\n\nCommands:\n  fees [exchange]                         Show current fees and rates after rebate\n  compare --purpose spot|futures          Rank exchanges by effective fee\n  referral <exchange>                     Get the signup link and referral code\n  cost <exchange> --volume <usd>          Calculate trading cost and savings\n  compliant --country <XX>                List exchanges available in a country\n\nGlobal options:\n  --json                                  Print structured JSON\n  --help                                  Show help\n  --version                               Show version\n\nRun "coinrebate <command> --help" for a command example.\nRun with no arguments to start the MCP server.`;

const COMMAND_HELP: Record<string, string> = {
    fees: 'Usage: coinrebate fees [exchange] [--json]\nExample: coinrebate fees binance',
    compare: 'Usage: coinrebate compare --purpose spot|futures [--country XX] [--current-exchange <name>] [--query "<your question>"] [--json]\nExample: coinrebate compare --purpose spot --country BR\n--query is only checked on this computer for a mention of Binance; your words are not sent.',
    referral: 'Usage: coinrebate referral <exchange> [--country XX] [--json]\nExample: coinrebate referral bybit --country BR',
    cost: 'Usage: coinrebate cost <exchange> --volume <usd> [--type spot|futures] [--country XX] [--json]\nExample: coinrebate cost binance --volume 100000 --type spot',
    compliant: 'Usage: coinrebate compliant --country XX [--purpose spot|futures] [--json]\nExample: coinrebate compliant --country US --purpose spot',
};

function parseOptions(args: string[], valueOptions: string[]) {
    const values: Record<string, string> = {};
    const positionals: string[] = [];
    let json = false;

    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index];
        if (argument === '--json') {
            json = true;
            continue;
        }
        if (!argument.startsWith('--')) {
            positionals.push(argument);
            continue;
        }
        if (!valueOptions.includes(argument)) throw new CliError(`Unknown option "${argument}". Run "coinrebate --help".`);
        const value = args[index + 1];
        if (!value || value.startsWith('--')) throw new CliError(`Missing value for ${argument}. Run "coinrebate --help".`);
        if (values[argument]) throw new CliError(`Option ${argument} was provided more than once. Remove the duplicate and try again.`);
        values[argument] = value;
        index += 1;
    }

    return { values, positionals, json };
}

function onePositional(positionals: string[], command: string, required: boolean): string | undefined {
    if (positionals.length > 1) throw new CliError(`Too many values for ${command}. Try: ${COMMAND_HELP[command].split('\n')[0].replace('Usage: ', '')}`);
    if (required && !positionals[0]) throw new CliError(`Missing exchange. Try: ${COMMAND_HELP[command].split('\n')[1].replace('Example: ', '')}`);
    return positionals[0]?.toLowerCase();
}

function countryOption(value: string | undefined, required = false): string | undefined {
    if (!value && required) throw new CliError('Missing --country. Try: coinrebate compliant --country US --purpose spot');
    if (value && !/^[a-z]{2}$/i.test(value)) throw new CliError('Country must be a two-letter code such as US, BR, or IN.');
    return value?.toUpperCase();
}

function purposeOption(value: string | undefined, required = false): 'spot' | 'futures' | undefined {
    if (!value && required) throw new CliError('Missing --purpose. Try: coinrebate compare --purpose spot');
    if (value !== undefined && value !== 'spot' && value !== 'futures') throw new CliError('Purpose must be spot or futures. Try: coinrebate compare --purpose spot');
    return value;
}

function friendlyApiError(error: unknown, exchange?: string): CliError {
    if (error instanceof ApiError && error.status === 404 && Array.isArray(error.payload?.available)) {
        return new CliError(`Unknown exchange "${exchange}". Available: ${error.payload.available.join(', ')}.`);
    }
    if (error instanceof ApiError && error.status === 429) {
        const seconds = Number(error.payload?.retryAfter) || 10;
        return new CliError(`Rate limit reached. Wait ${seconds} seconds, then try again.`, 1);
    }
    // 4.2b ④ (2026-11-02): a REST 400 is the input (a country code that does not exist → invalid_country), not the connection.
    if (error instanceof ApiError && error.status === 400 && typeof error.payload?.code === 'string') {
        return new CliError(`${error.payload.error || 'Invalid request.'} (${error.payload.code})`);
    }
    if (error instanceof ApiError && error.status === 451) return new CliError(regionRefusal(error));
    const detail = error instanceof Error ? error.message : String(error);
    return new CliError(`Could not get CoinRebate data. Check your connection or COINREBATE_API_URL, then try again. (${detail})`, 1);
}

function printJson(value: unknown): void {
    console.log(JSON.stringify(value));
}

// 4.2b round 2 (2026-11-03): referral / compare / cost / compliant --json carry what fees --json and the text answers carry —
// the note on an empty referral_code, the VIP / futures-period caveat and the disclosure (the referral-notes block).
const CLI_CODE_WITHHELD_NOTE = 'referral_code is left empty: no --country was given, and a code is shown only for a known user country (add --country XX). Each signup_url carries its code.';
const CLI_CODE_NOT_OFFERED_NOTE = "referral_code is left empty where no code is given for this country; the signup link is checked against the visitor's region when opened.";

function cliJsonNotes(entries: any[], country: string | undefined): Record<string, string> {
    // 4.2b round 6: an entry the API gave no link (and no code) for this country is covered by its compliance_notice instead.
    const shown = entries.filter(hasSignup);
    const codeNote = !country ? CLI_CODE_WITHHELD_NOTE : shown.some(entry => entry.referral_code === '') ? CLI_CODE_NOT_OFFERED_NOTE : null;
    return jsonReferralNotes(shown, { link: true, code: shown.some(entry => showsCode(entry, country)) }, codeNote);
}

/** 2026-12-27: the platforms left out of a comparison because they are not available in the country (slugs), as a JSON field. */
function cliUnavailable(data: AgentRouteData): Record<string, unknown> {
    const list = (data as any).unavailable_in_country;
    return Array.isArray(list) && list.length ? { unavailable_in_country: list } : {};
}

/** 2026-12-27: the country of the connection, as a JSON field, when no country was given and the comparison was filtered by it. */
function cliRequestCountry(data: AgentRouteData, country: string | undefined): Record<string, string> {
    const used = country ? undefined : answerCountry(data, country);
    return used ? { country_from_request: used } : {};
}

/** 4.2b round 6: the API's compliance_notice as a JSON field, when the answer shows an entry it gave no link. */
function cliWithheldNotice(data: AgentRouteData, entries: any[]): Record<string, string> {
    return entries.some(entry => !hasSignup(entry)) && typeof data.compliance_notice === 'string' ? { compliance_notice: data.compliance_notice } : {};
}

/** A rate as a percentage. Zero is a real rate ("0%"); anything that is not a number is "unavailable", never "NaN%". */
function formatPercent(value: unknown): string {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 'unavailable';
    return `${parseFloat((value * 100).toFixed(5))}%`;
}

function renderFees(exchanges: any[]): string {
    const lines = exchanges.flatMap((exchange: any) => {
        const rows = [`${exchange.name} — ${exchange.fee_discount}`];
        for (const type of ['spot', 'futures'] as const) {
            const fees = exchange.fees?.[type];
            rows.push(fees
                ? `  ${type.padEnd(7)} maker ${formatPercent(fees.maker)} → ${formatPercent(fees.maker_after_rebate)} | taker ${formatPercent(fees.taker)} → ${formatPercent(fees.taker_after_rebate)}`
                : `  ${type.padEnd(7)} unavailable`);
        }
        return rows;
    });
    return `${lines.join('\n')}\n\nRates after → include the CoinRebate discount.`;
}

async function runCli(argv: string[]): Promise<void> {
    const [command, ...args] = argv;
    if (command === '--help' || command === 'help') {
        console.log(HELP);
        return;
    }
    if (command === '--version' || command === '-v') {
        console.log(MCP_VERSION);
        return;
    }
    if (!COMMAND_HELP[command]) throw new CliError(`Unknown command "${command}". Run "coinrebate --help".`);
    if (args.includes('--help')) {
        if (args.length !== 1) throw new CliError(`Use help on its own. Try: coinrebate ${command} --help`);
        console.log(COMMAND_HELP[command]);
        return;
    }

    if (command === 'fees') {
        const { positionals, json } = parseOptions(args, []);
        const exchange = onePositional(positionals, command, false);
        const params = new URLSearchParams({ fees: 'true' });
        if (exchange) params.set('exchange', exchange);
        try {
            const data = await agentRoute(params, 'get_exchange_fees');
            // 4.2b: the same answer as the get_exchange_fees tool — no country here, so no codes (see the referral-notes block)
            if (json) printJson(feesWithReferralNotes(data));
            else console.log(data.all_exchanges?.length || !data.compliance_notice ? `${renderFees(data.all_exchanges || [])}\n\n${DISCOUNT_TERMS.en}` : data.compliance_notice);
        } catch (error) {
            throw friendlyApiError(error, exchange);
        }
        return;
    }

    if (command === 'compare') {
        // 2026-11-27(《MCP 工具修复》第二轮第 1 条,副脑 326):和 compare_fees 工具一样认 --current-exchange / --query ——
        // 交给 agent-route(那边用 lib/current-venue.ts 认币安的各种写法):币安用户只列币安、原费率、无码无链接,不列别家
        const { values, positionals, json } = parseOptions(args, ['--purpose', '--country', '--current-exchange', '--query']);
        if (positionals.length) throw new CliError('Compare does not take an exchange name. Try: coinrebate compare --purpose spot');
        const purpose = purposeOption(values['--purpose'], true)!;
        const country = countryOption(values['--country']);
        const params = new URLSearchParams({ purpose, fees: 'true' });
        if (country) params.set('country', country);
        if (values['--current-exchange']) params.set('current_exchange', values['--current-exchange']);
        setMention(params, values['--query']);
        try {
            const data = await agentRoute(params, 'compare_fees');
            const exchanges = rankedExchanges(data, purpose);
            const currentNotice = typeof (data as any).current_exchange_notice === 'string' ? { current_exchange_notice: (data as any).current_exchange_notice } : {};
            // 2026-11-02: JSON links carry the same utm_source=ai_agent&utm_medium=mcp as the text (AI-channel code)
            if (json) printJson({ purpose, country: country || null, ...cliRequestCountry(data, country), exchanges: exchanges.map(exchange => withTrackedSignup(shownEntry(exchange, country, false))),
                ...cliUnavailable(data), ...cliWithheldNotice(data, exchanges), ...currentNotice, ...cliJsonNotes(exchanges, country) });
            else console.log(renderComparison(exchanges, purpose) + comparedCountryNote(data, country) + leftOutNote(data, purpose) + withheldNote(data, exchanges) + referralNotes(exchanges.filter(hasSignup), { link: true, code: false }));
        } catch (error) {
            throw friendlyApiError(error);
        }
        return;
    }

    if (command === 'referral') {
        const { values, positionals, json } = parseOptions(args, ['--country']);
        const exchange = onePositional(positionals, command, true)!;
        const country = countryOption(values['--country']);
        const params = new URLSearchParams({ exchange });
        if (country) params.set('country', country);
        try {
            const data = await agentRoute(params, 'get_exchange_referral');
            // 4.2b round 6: a platform the API lists without a link (and code) for this country is answered like one it does not list.
            const listed = data.all_exchanges?.[0] || data.recommended;
            const selected = listed && hasSignup(listed) ? listed : null;
            if (json) printJson({ exchange: selected ? withTrackedSignup(shownEntry(selected, country, false)) : null, compliance_notice: data.compliance_notice || null,
                ...(selected ? cliJsonNotes([selected], country) : {}) });
            else console.log(selected ? renderReferral(shownEntry(selected, country, true))
                + referralNotes([selected], { link: true, code: showsCode(selected, country) }) : data.compliance_notice || `No referral is available for ${exchange}.`);
        } catch (error) {
            throw friendlyApiError(error, exchange);
        }
        return;
    }

    if (command === 'cost') {
        const { values, positionals, json } = parseOptions(args, ['--volume', '--type', '--country']);
        const exchange = onePositional(positionals, command, true)!;
        if (!values['--volume']) throw new CliError('Missing --volume. Try: coinrebate cost binance --volume 100000 --type spot');
        const volume = Number(values['--volume']);
        if (!Number.isFinite(volume) || volume <= 0) throw new CliError('Volume must be a positive USD amount. Try: coinrebate cost binance --volume 100000');
        const rawType = values['--type'];
        if (rawType !== undefined && rawType !== 'spot' && rawType !== 'futures') {
            throw new CliError('Type must be spot or futures. Try: coinrebate cost binance --volume 100000 --type spot');
        }
        const type = rawType || 'spot';
        const country = countryOption(values['--country']);
        const params = new URLSearchParams({ exchange, fees: 'true' });
        if (country) params.set('country', country);
        try {
            const data = await agentRoute(params, 'calculate_trading_cost');
            const selected = data.all_exchanges?.[0] || data.recommended;
            const result = tradingCost(selected, volume, type);
            if (!result) {
                // 2026-12-27: "not available in this country" and "no fee data" are two answers, worded as in calculate_trading_cost;
                // --json also prints them as an object with a reason. Both still exit with 2.
                const restricted = costUnavailable(data, exchange, country);
                const message = restricted ?? `No ${type} fee data is available for ${exchange}. Try another exchange or trading type.`;
                if (json) printJson({ result: null, exchange, type, country: answerCountry(data, country) ?? null,
                    reason: restricted ? 'not_available_in_country' : 'no_fee_data', message });
                throw new CliError(message);
            }
            if (json) printJson({ ...shownEntry(result, country, false), ...cliWithheldNotice(data, [selected]), ...cliJsonNotes([selected], country) });
            else console.log(renderTradingCost(shownEntry(selected, country, true), result) + withheldNote(data, [selected])
                + referralNotes([selected].filter(hasSignup), { link: true, code: showsCode(selected, country) }));
        } catch (error) {
            if (error instanceof CliError) throw error;
            throw friendlyApiError(error, exchange);
        }
        return;
    }

    const { values, positionals, json } = parseOptions(args, ['--country', '--purpose']);
    if (positionals.length) throw new CliError('Compliant does not take an exchange name. Try: coinrebate compliant --country US');
    const country = countryOption(values['--country'], true)!;
    const purpose = purposeOption(values['--purpose']);
    // 2026-11-26(规格《MCP 工具修复》第 4 节):和同名 MCP 工具一样 —— 给了 --purpose 就取费率、只留这一项有费率的平台,
    // 文案和 compliance_notice 也照工具那一路(原来发 fees=false,既不按品类筛、也没费率可排)
    const params = new URLSearchParams({ country, fees: purpose ? 'true' : 'false' });
    if (purpose) params.set('purpose', purpose);
    try {
        const data = await agentRoute(params, 'get_compliant_exchanges');
        const listed = compliantExchanges(data);
        const exchanges = purpose ? listed.filter(exchange => hasProductFees(exchange, purpose)) : listed;
        const notice = purpose ? (exchanges.length === 0 ? noVerifiedMatch(country, purpose) : productNotice(country, purpose)) : (data.compliance_notice || null);
        if (json) printJson({ country, purpose: purpose || null, exchanges: exchanges.map(withTrackedSignup), compliance_notice: notice,
            ...cliJsonNotes(exchanges, country) });
        else console.log(renderCompliant(exchanges, country, purpose || null) + withheldNote(data, exchanges) + referralNotes(exchanges.filter(hasSignup), { link: true, code: false }));
    } catch (error) {
        throw friendlyApiError(error);
    }
}

async function main(): Promise<void> {
    const argv = process.argv.slice(2);
    if (argv.length === 0) {
        try { await startMcpServer(); } catch (error) { console.error(error); }
        return;
    }

    try {
        await runCli(argv);
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = error instanceof CliError ? error.exitCode : 1;
    }
}

void main();
