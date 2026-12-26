/**
 * @fileoverview `EdgarApiService.resolveCik` exercised against the real service with
 * `globalThis.fetch` stubbed, rather than mocked away at a tool-test call site. Covers
 * the name passes (exact → prefix → substring, including corporate-suffix normalization,
 * #107), resolution within the best tier — a suffix-dropped exact match, and former names
 * that tie current ones but never outrank them (#155) — the comma, period, and apostrophe
 * fold (#210), whitespace runs and spaced initials (#219), word boundaries on the prefix and
 * substring tiers (#218), the listed-symbol lookup (including the dotted share-class
 * retry, #110), the ticker-spelling readings and non-US exchange codes (#235), former tickers
 * and a listed symbol's earlier holders (#237), the word-order tier (#236), and the names the
 * file used to list companies under (#352). The registry
 * fixture mirrors live `company_tickers.json` rows verbatim, and the former names are the
 * committed asset — the suffix and share-class shapes these behaviors turn on only exist in
 * real titles. The former-ticker asset is replaced by rows copied from it, so each case pins
 * exact holders and months.
 * @module tests/services/edgar/edgar-api-service.resolve-cik
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { config, formerTickerRows } = vi.hoisted(() => ({
  config: {
    userAgent: 'test test@example.com',
    rateLimitRps: 1000,
    rateLimitCooldownSeconds: 600,
    tickerCacheTtl: 3600,
    mirrorFallbackLive: true,
  },
  /** Rows copied from `src/services/edgar/data/former-tickers.json` (#237, #352). */
  formerTickerRows: [
    ['AAIC-PB', '0001209028', '2023-12', 'Arlington Asset Investment Corp.'],
    ['AET', '0001122304', '2021-11', 'AETNA INC /PA/'],
    ['AIFLF', '0001065199', '2020-05', 'AIFUL CORP /FI'],
    ['AMRK', '0001591588', '2025-12', 'A-Mark Precious Metals, Inc.'],
    ['ASGLF', '0000007646', '2021-11', 'AGC Inc./ADR'],
    ['BANFP', '0000867655', '2019-07', 'BancFirst Corporation'],
    ['BBBY', '0001130713', '2026-09', 'NEIGHBORHOOD INTELLIGENCE, INC.'],
    ['BBBY', '0000886158', '2023-05', 'BED BATH & BEYOND INC'],
    ['BBBY-WT', '0001130713', '2026-08', 'BED BATH & BEYOND, INC.'],
    ['BBBYQ', '0000886158', '2023-10', 'BED BATH & BEYOND INC'],
    ['BCR', '0000009892', '2020-10', 'BARD C R INC /NJ/'],
    ['BIPH', '0001788348', '2024-03', 'Brookfield Infrastructure Corp'],
    ['BK', '0001390777', '2026-04', 'Bank of New York Mellon Corp'],
    ['BLDE', '0001779128', '2025-08', 'Blade Air Mobility, Inc.'],
    ['BRKKD', '0001532926', '2020-10', 'BRK, Inc.'],
    ['BRTHY', '0000014595', '2021-11', 'BROTHER INDUSTRIES LTD/ADR/'],
    ['CHUBB', '0001665658', '2020-05', 'CommerceHub, Inc.'],
    ['CMFT', '0001179500', '2020-11', 'COMMUNITY FIRST INC'],
    ['DINE', '0000078536', '2020-05', 'REWARDS NETWORK INC'],
    ['EDNMY', '0001581671', '2021-11', 'Edenred/ADR'],
    ['EXAS', '0001124140', '2026-03', 'EXACT SCIENCES CORP'],
    ['GOOG', '0001288776', '2019-07', 'Google Inc.'],
    ['GOOGL', '0001288776', '2019-07', 'Google Inc.'],
    ['GTLL', '0000932021', '2026-11', 'GLOBAL TECHNOLOGIES LTD'],
    ['HNT', '0000916085', '2020-05', 'HEALTH NET INC'],
    ['K', '0000055067', '2025-12', 'KELLANOVA'],
    ['K-WI', '0000055067', '2023-10', 'KELLOGG CO'],
    ['KED', '0001363890', '2020-05', 'KAYNE ANDERSON ENERGY DEVELOPMENT CO'],
    ['LC', '0001409970', '2026-04', 'LendingClub Corp'],
    ['RAD', '0000084129', '2023-11', 'RITE AID CORP'],
    ['RADCQ', '0000084129', '2024-09', 'RITE AID CORP'],
    ['SHCAF', '0000800840', '2021-11', 'SHARP CORP /FI'],
    ['SIX', '0000701374', '2024-06', 'Six Flags Entertainment Corp'],
    ['STR', '0001949543', '2025-08', 'Sitio Royalties Corp.'],
    ['STR', '0001703785', '2023-01', 'Sitio Royalties Corp.'],
    ['STR', '0000751652', '2020-05', 'DOMINION QUESTAR CORP'],
    ['TTN', '0000032258', '2020-05', 'TITAN CORP'],
    ['TWTR', '0001418091', '2023-02', 'TWITTER, INC.'],
    ['VARI', '0001079028', '2020-05', 'VARIAN INC'],
    ['VJET', '0001582581', '2024-04', 'voxeljet AG'],
    ['XL', '0000875159', '2020-05', 'XL GROUP LTD'],
    ['XOM', '0000034088', '2026-04', 'EXXON MOBIL CORP'],
  ],
}));

vi.mock('@/config/server-config.js', () => ({ getServerConfig: () => config }));
vi.mock('@/services/edgar/mirror/index.js', () => ({ getEdgarMirror: () => undefined }));
vi.mock('@/services/edgar/data/former-tickers.json', () => ({ default: formerTickerRows }));

import { CallScope } from '@/services/edgar/call-scope.js';
import { getEdgarApiService, initEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { isForeignShareListing } from '@/services/edgar/former-listed-names.js';
import type { CikMatch } from '@/services/edgar/types.js';

const scope = () => new CallScope(new AbortController().signal);

/**
 * Rows copied verbatim from `https://www.sec.gov/files/company_tickers.json`.
 * The suffix pairs (`TORO CO` / `TORO CORP.`, the two Blue Owls, the two Fluents)
 * are real distinct registrants that differ only in suffix form — the exact case
 * suffix normalization must not conflate.
 */
const REGISTRY: Array<{ cik_str: number; ticker: string; title: string }> = [
  { cik_str: 1108134, ticker: 'BBT', title: 'Beacon Financial Corp' },
  { cik_str: 737758, ticker: 'TTC', title: 'TORO CO' },
  { cik_str: 1941131, ticker: 'TORO', title: 'TORO CORP.' },
  { cik_str: 1823945, ticker: 'OWL', title: 'BLUE OWL CAPITAL INC.' },
  { cik_str: 1655888, ticker: 'OBDC', title: 'Blue Owl Capital Corp' },
  { cik_str: 1460329, ticker: 'FLNT', title: 'Fluent, Inc.' },
  { cik_str: 1758124, ticker: 'CNTMF', title: 'Fluent Corp.' },
  { cik_str: 1817511, ticker: 'SOPAQ', title: 'SOCIETY PASS INCORPORATED.' },
  { cik_str: 1410636, ticker: 'AWK', title: 'American Water Works Company, Inc.' },
  { cik_str: 867840, ticker: 'POCI', title: 'PRECISION OPTICS CORPORATION, INC.' },
  { cik_str: 1584273, ticker: 'SNROY', title: 'Sanrio Company, Ltd./ADR' },
  { cik_str: 1067983, ticker: 'BRK-B', title: 'BERKSHIRE HATHAWAY INC' },
  { cik_str: 1067983, ticker: 'BRK-A', title: 'BERKSHIRE HATHAWAY INC' },
  { cik_str: 14693, ticker: 'BF-B', title: 'BROWN FORMAN CORP' },
  { cik_str: 789019, ticker: 'MSFT', title: 'MICROSOFT CORP' },
  // Name tiers (#155): each group holds an exact or sole-prefix hit beside weaker ones.
  { cik_str: 320193, ticker: 'AAPL', title: 'Apple Inc.' },
  { cik_str: 1418121, ticker: 'APLE', title: 'Apple Hospitality REIT, Inc.' },
  { cik_str: 63330, ticker: 'MLP', title: 'MAUI LAND & PINEAPPLE CO INC' },
  { cik_str: 1134982, ticker: 'AAPI', title: 'Apple iSports Group, Inc.' },
  { cik_str: 1938109, ticker: 'PAPL', title: 'Pineapple Financial Inc.' },
  { cik_str: 1710495, ticker: 'PNXP', title: 'PINEAPPLE EXPRESS CANNABIS Co' },
  { cik_str: 780571, ticker: 'ITRI', title: 'ITRON, INC.' },
  { cik_str: 91668, ticker: 'SODI', title: 'SOLITRON DEVICES INC' },
  { cik_str: 844985, ticker: 'POSC', title: 'POSITRON CORP' },
  { cik_str: 942126, ticker: 'TAIT', title: 'TAITRON COMPONENTS INC' },
  { cik_str: 1866633, ticker: 'CCSI', title: 'Consensus Cloud Solutions, Inc.' },
  { cik_str: 1494891, ticker: 'SRTS', title: 'Sensus Healthcare, Inc.' },
  { cik_str: 1001838, ticker: 'SCCO', title: 'SOUTHERN COPPER CORP/' },
  { cik_str: 92122, ticker: 'SO', title: 'SOUTHERN CO' },
  { cik_str: 702165, ticker: 'NSC', title: 'NORFOLK SOUTHERN CORP' },
  { cik_str: 92122, ticker: 'SOJC', title: 'SOUTHERN CO' },
  { cik_str: 1747777, ticker: 'OTF', title: 'Blue Owl Technology Finance Corp.' },
  { cik_str: 86312, ticker: 'TRV', title: 'TRAVELERS COMPANIES, INC.' },
  { cik_str: 1326801, ticker: 'META', title: 'Meta Platforms, Inc.' },
  // Suffixes outside the four buckets (#107): dropped for a bare query, never merged.
  { cik_str: 312069, ticker: 'BCS', title: 'BARCLAYS PLC' },
  { cik_str: 312070, ticker: 'ATMP', title: 'BARCLAYS BANK PLC' },
  { cik_str: 1552275, ticker: 'SUN', title: 'Sunoco LP' },
  { cik_str: 2089661, ticker: 'SUNC', title: 'SunocoCorp LLC' },
  { cik_str: 887028, ticker: 'RTNTF', title: 'RIO TINTO LTD' },
  { cik_str: 863064, ticker: 'RIO', title: 'RIO TINTO PLC' },
  // Commas, periods, and apostrophes a query may leave out (#210), beside the registrants a
  // weaker tier reaches when it does.
  { cik_str: 1236275, ticker: 'QXO', title: 'QXO, Inc.' },
  { cik_str: 36104, ticker: 'USB', title: 'US BANCORP \\DE\\' },
  { cik_str: 1951070, ticker: 'MH', title: 'McGraw Hill, Inc.' },
  { cik_str: 1632790, ticker: 'ENR', title: 'ENERGIZER HOLDINGS, INC.' },
  { cik_str: 2012383, ticker: 'BLK', title: 'BlackRock, Inc.' },
  { cik_str: 832327, ticker: 'BKT', title: 'BLACKROCK INCOME TRUST, INC.' },
  { cik_str: 1512673, ticker: 'XYZ', title: 'Block, Inc.' },
  { cik_str: 12659, ticker: 'HRB', title: 'H&R BLOCK INC' },
  { cik_str: 794367, ticker: 'M', title: "Macy's, Inc." },
  { cik_str: 1449794, ticker: 'EMYB', title: 'Embassy Bancorp, Inc.' },
  { cik_str: 27093, ticker: 'USAU', title: 'U.S. GOLD CORP.' },
  { cik_str: 1947244, ticker: 'USGO', title: 'U.S. GoldMining Inc.' },
  // Later SPACs whose titles extend an earlier one's former name mid-word, and a title holding
  // a delisted symbol mid-word (#218).
  { cik_str: 2099656, ticker: 'HLXC', title: 'Helix Acquisition Corp. III' },
  { cik_str: 2030482, ticker: 'PLMK', title: 'Plum Acquisition Corp. IV' },
  { cik_str: 2128045, ticker: 'BCCQ', title: 'Bleichroeder Acquisition Corp. III' },
  { cik_str: 1724009, ticker: 'PRT', title: 'PermRock Royalty Trust' },
  // Conformed names that space their initials (#219).
  { cik_str: 91419, ticker: 'SJM', title: 'J M SMUCKER Co' },
  { cik_str: 728535, ticker: 'JBHT', title: 'HUNT J B TRANSPORT SERVICES INC' },
  { cik_str: 1025378, ticker: 'WPC', title: 'W. P. Carey Inc.' },
  // Seven titles that start with the word `Core`, in registry order, and no former name that
  // does: one prefix tier holding more candidates than any cut short of all of them (#229).
  { cik_str: 1856525, ticker: 'CNM', title: 'Core & Main, Inc.' },
  { cik_str: 1710366, ticker: 'CNR', title: 'Core Natural Resources, Inc.' },
  { cik_str: 1839341, ticker: 'CORZ', title: 'Core Scientific, Inc./tx' },
  { cik_str: 1958086, ticker: 'CLB', title: 'Core Laboratories Inc. /DE/' },
  { cik_str: 1026655, ticker: 'CMT', title: 'CORE MOLDING TECHNOLOGIES INC' },
  { cik_str: 1853599, ticker: 'CCOOF', title: 'CORE SILVER CORP.' },
  { cik_str: 1649009, ticker: 'CHAI', title: 'Core AI Holdings, Inc.' },
  // Ticker spellings vendors write that the file does not list (#235), from the 2026-11-08 file:
  // symbols a venue code follows, the classes a run-together spelling names, roots listed only
  // as hyphenated classes, the registrants the period fold reached instead, and the names an
  // uppercase-only reading must leave to the name passes.
  { cik_str: 1334933, ticker: 'UEC', title: 'URANIUM ENERGY CORP' },
  { cik_str: 766011, ticker: 'CMCL', title: 'Caledonia Mining Corp Plc' },
  { cik_str: 1406234, ticker: 'BIP', title: 'Brookfield Infrastructure Partners L.P.' },
  { cik_str: 1406234, ticker: 'BIP-PA', title: 'Brookfield Infrastructure Partners L.P.' },
  { cik_str: 886982, ticker: 'GS', title: 'GOLDMAN SACHS GROUP INC' },
  { cik_str: 1131399, ticker: 'GSK', title: 'GSK plc' },
  { cik_str: 311337, ticker: 'SU', title: 'SUNCOR ENERGY INC' },
  { cik_str: 831001, ticker: 'C', title: 'CITIGROUP INC' },
  { cik_str: 19617, ticker: 'JPM', title: 'JPMORGAN CHASE & CO' },
  { cik_str: 19617, ticker: 'JPM-PK', title: 'JPMORGAN CHASE & CO' },
  { cik_str: 895421, ticker: 'MS', title: 'MORGAN STANLEY' },
  { cik_str: 895421, ticker: 'MS-PA', title: 'MORGAN STANLEY' },
  { cik_str: 759944, ticker: 'CFG', title: 'CITIZENS FINANCIAL GROUP INC/RI' },
  { cik_str: 759944, ticker: 'CFG-PH', title: 'CITIZENS FINANCIAL GROUP INC/RI' },
  { cik_str: 1004980, ticker: 'PCG', title: 'PG&E Corp' },
  { cik_str: 1004980, ticker: 'PCG-PE', title: 'PG&E Corp' },
  { cik_str: 75488, ticker: 'PCG-PA', title: 'PACIFIC GAS & ELECTRIC Co' },
  { cik_str: 1571776, ticker: 'CHMI', title: 'Cherry Hill Mortgage Investment Corp' },
  { cik_str: 1571776, ticker: 'CHMI-PB', title: 'Cherry Hill Mortgage Investment Corp' },
  { cik_str: 1281761, ticker: 'RF', title: 'REGIONS FINANCIAL CORP' },
  { cik_str: 1281761, ticker: 'RF-PF', title: 'REGIONS FINANCIAL CORP' },
  { cik_str: 9326, ticker: 'BCPC', title: 'BALCHEM CORP' },
  { cik_str: 14930, ticker: 'BC', title: 'BRUNSWICK CORP' },
  { cik_str: 14930, ticker: 'BC-PC', title: 'BRUNSWICK CORP' },
  { cik_str: 1598655, ticker: 'GLOP-PA', title: 'GasLog Partners LP' },
  { cik_str: 1598655, ticker: 'GLOP-PB', title: 'GasLog Partners LP' },
  { cik_str: 1598655, ticker: 'GLOP-PC', title: 'GasLog Partners LP' },
  { cik_str: 1660734, ticker: 'TRTN-PA', title: 'Triton International Ltd' },
  { cik_str: 1660734, ticker: 'TRTN-PG', title: 'Triton International Ltd' },
  { cik_str: 1660734, ticker: 'TRTN-PB', title: 'Triton International Ltd' },
  { cik_str: 14693, ticker: 'BF-A', title: 'BROWN FORMAN CORP' },
  { cik_str: 1039828, ticker: 'ANG-PD', title: 'American National Group Inc.' },
  { cik_str: 1403528, ticker: 'OAK-PA', title: 'Brookfield Oaktree Holdings, LLC' },
  { cik_str: 1403528, ticker: 'OAK-PB', title: 'Brookfield Oaktree Holdings, LLC' },
  { cik_str: 1865200, ticker: 'ANGX', title: 'Angel Studios, Inc.' },
  { cik_str: 1275187, ticker: 'ANGO', title: 'ANGIODYNAMICS INC' },
  { cik_str: 1431567, ticker: 'OVLY', title: 'Oak Valley Bancorp' },
  { cik_str: 1865429, ticker: 'OAKV', title: 'Oak View Bankshares, Inc.' },
  { cik_str: 1167419, ticker: 'RIOT', title: 'Riot Platforms, Inc.' },
  { cik_str: 1306965, ticker: 'SHEL', title: 'Shell plc' },
  { cik_str: 756894, ticker: 'B', title: 'BARRICK MINING CORP' },
  { cik_str: 313807, ticker: 'BP', title: 'BP PLC' },
  { cik_str: 2031561, ticker: 'ALDF', title: 'Aldel Financial II Inc.' },
  { cik_str: 2031561, ticker: 'ALDF.U', title: 'Aldel Financial II Inc.' },
  // Former tickers' holders as listed today, and today's holders of reused symbols (#237), from
  // the 2026-11-13 file: AMRK is Gold.com's, BLDE Strata's, BK BNY's; BK Technologies is the
  // registrant the name passes reach for `bk`, and Strata the one they reach for `str`.
  { cik_str: 1591588, ticker: 'GOLD', title: 'Gold.com, Inc.' },
  { cik_str: 1779128, ticker: 'SRTA', title: 'Strata Critical Medical, Inc.' },
  { cik_str: 1390777, ticker: 'BNY', title: 'Bank of New York Mellon Corp' },
  { cik_str: 1390777, ticker: 'BNY-PK', title: 'Bank of New York Mellon Corp' },
  { cik_str: 2186, ticker: 'BKTI', title: 'BK Technologies Corp' },
  { cik_str: 2115436, ticker: 'XOM', title: 'ExxonMobil Holdings Corp' },
  { cik_str: 1716621, ticker: 'VJET', title: 'Flyte Aviation, Inc.' },
  // Registrants a former ticker names exactly (`CHUBB`) or begins (`DINE`) whose holder is
  // listed no more (#237).
  { cik_str: 896159, ticker: 'CB', title: 'Chubb Ltd' },
  { cik_str: 49754, ticker: 'DIN', title: 'Dine Brands Global, Inc.' },
  // A listed name holding a former ticker inside a word (`EXAS`), and a company one of whose
  // former names, `mar ked mineral exploration, inc.`, holds another as a word (`KED`).
  { cik_str: 2109869, ticker: 'XLAB', title: 'Exascale Labs Holdings Inc.' },
  { cik_str: 1392694, ticker: 'SURG', title: 'SurgePays, Inc.' },
  // A conformed name that inverts the name callers write (#236).
  { cik_str: 316709, ticker: 'SCHW', title: 'SCHWAB CHARLES CORP' },
  { cik_str: 316709, ticker: 'SCHW-PD', title: 'SCHWAB CHARLES CORP' },
  { cik_str: 316709, ticker: 'SCHW-PJ', title: 'SCHWAB CHARLES CORP' },
  // Companies listed under another name before (#352), the company one former ticker is now
  // listed for, and an inverted name SEC ends with a state tag.
  { cik_str: 1409970, ticker: 'HAPN', title: 'Happen, Inc.' },
  { cik_str: 1130713, ticker: 'NXH', title: 'NEIGHBORHOOD INTELLIGENCE, INC.' },
  { cik_str: 1652044, ticker: 'GOOGL', title: 'Alphabet Inc.' },
  { cik_str: 1652044, ticker: 'GOOG', title: 'Alphabet Inc.' },
  { cik_str: 882184, ticker: 'DHI', title: 'HORTON D R INC /DE/' },
  { cik_str: 932781, ticker: 'FCCO', title: 'FIRST COMMUNITY CORP /SC/' },
  { cik_str: 760498, ticker: 'BANF', title: 'BANCFIRST CORP /OK/' },
  // Hyphenated names SEC lists space-separated and names SEC lists without leading "The" (#326),
  // copied verbatim from `company_tickers.json`.
  { cik_str: 21344, ticker: 'KO', title: 'COCA COLA CO' },
  { cik_str: 1650107, ticker: 'CCEP', title: 'COCA-COLA EUROPACIFIC PARTNERS plc' },
  { cik_str: 317540, ticker: 'COKE', title: 'Coca-Cola Consolidated, Inc.' },
  { cik_str: 21665, ticker: 'CL', title: 'COLGATE PALMOLIVE CO' },
  { cik_str: 55785, ticker: 'KMB', title: 'KIMBERLY CLARK CORP' },
  { cik_str: 354950, ticker: 'HD', title: 'HOME DEPOT, INC.' },
  { cik_str: 39911, ticker: 'GAP', title: 'GAP INC' },
  { cik_str: 1699150, ticker: 'IR', title: 'Ingersoll Rand Inc.' },
  { cik_str: 104169, ticker: 'WMT', title: 'Walmart Inc.' },
  {
    cik_str: 1340909,
    ticker: 'GJO',
    title: 'STRATS SM TRUST FOR WAL-MART STORES, INC. SECURITIES, SERIES 2005-4',
  },
  { cik_str: 1296774, ticker: 'NCTY', title: 'The9 LTD' },
  // Names SEC writes in ASCII, with `&` for "and" and a slash or a space where callers write
  // another mark (#334), copied verbatim from `company_tickers.json`.
  { cik_str: 1001250, ticker: 'EL', title: 'ESTEE LAUDER COMPANIES INC' },
  { cik_str: 814052, ticker: 'TELFY', title: 'TELEFONICA S A' },
  { cik_str: 1132597, ticker: 'ITUB', title: 'Itau Unibanco Holding S.A.' },
  { cik_str: 353278, ticker: 'NVO', title: 'NOVO NORDISK A S' },
  { cik_str: 1071321, ticker: 'TKC', title: 'TURKCELL ILETISIM HIZMETLERI A S' },
  { cik_str: 1532173, ticker: 'KOZAY', title: 'Turk Altin Isletmeleri A.S./ADR' },
  { cik_str: 200406, ticker: 'JNJ', title: 'JOHNSON & JOHNSON' },
  { cik_str: 732717, ticker: 'T', title: 'AT&T INC.' },
  { cik_str: 799292, ticker: 'MHO', title: 'M/I HOMES, INC.' },
  { cik_str: 39263, ticker: 'CFR', title: 'CULLEN/FROST BANKERS, INC.' },
  { cik_str: 740806, ticker: 'FMBM', title: 'F&M BANK CORP' },
  // Names holding a delisted company's whole name inside them, and one that is another's but for
  // its tag (#353).
  { cik_str: 1976695, ticker: 'MNDR', title: 'Mobile-health Network Solutions' },
  { cik_str: 813298, ticker: 'DXLG', title: 'DESTINATION XL GROUP, INC.' },
  { cik_str: 1736510, ticker: 'NICHX', title: 'Variant Alternative Income Fund' },
  { cik_str: 1999001, ticker: 'FUN', title: 'Six Flags Entertainment Corporation/NEW' },
  { cik_str: 815097, ticker: 'CCL', title: 'CARNIVAL CORP' },
  { cik_str: 1125259, ticker: 'CUK', title: 'CARNIVAL PLC' },
  // Substring registrants overlapping foreign /ADR or /FI former listings, and a currently listed
  // company whose former name in former-names.json ties a former listed company (#353).
  { cik_str: 880266, ticker: 'AGCO', title: 'AGCO CORP /DE' },
  { cik_str: 1981535, ticker: 'SBET', title: 'Sharplink, Inc.' },
  { cik_str: 1630212, ticker: 'CHGA', title: 'CHG Global Holdings Corp' },
  { cik_str: 1330016, ticker: 'BSGT', title: 'Basis Global Technologies, Inc.' },
  // A name holding another company's exact former name inside it (`square, inc.` is Block's).
  { cik_str: 2026053, ticker: 'PS', title: 'PERSHING SQUARE INC.' },
  // A ticker that is the first word of another company's name.
  { cik_str: 1841610, ticker: 'ROSS', title: 'BPGC Acquisition Corp.' },
  { cik_str: 745732, ticker: 'ROST', title: 'ROSS STORES, INC.' },
];

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

/** Serve the registry fixture for company_tickers.json and an empty MF file. */
function stubRegistryFetch(
  registry: ReadonlyArray<{ cik_str: number; ticker: string; title: string }> = REGISTRY,
) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.includes('company_tickers_mf.json')) {
        return jsonResponse({ fields: ['cik', 'seriesId', 'classId', 'symbol'], data: [] });
      }
      if (url.includes('company_tickers.json')) {
        return jsonResponse(Object.fromEntries(registry.map((row, i) => [String(i), row])));
      }
      throw new Error(`unexpected fetch: ${url}`);
    }),
  );
}

/** Resolve and assert a single match, returning it. */
async function resolveOne(query: string): Promise<CikMatch> {
  const resolved = await getEdgarApiService().resolveCik(query, scope());
  expect(Array.isArray(resolved), `expected a single match for '${query}'`).toBe(false);
  return resolved as CikMatch;
}

/** Resolve and return the CIKs, whatever the arity. */
async function resolveCiks(query: string): Promise<string[]> {
  const resolved = await getEdgarApiService().resolveCik(query, scope());
  return (Array.isArray(resolved) ? resolved : [resolved]).map((m) => m.cik);
}

describe('EdgarApiService.resolveCik', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubRegistryFetch();
    initEdgarApiService();
  });

  afterEach(() => vi.unstubAllGlobals());

  // --- Characterization: the passes that already work ---

  it('resolves a ticker through the short-alphabetic fast path', async () => {
    expect((await resolveOne('MSFT')).cik).toBe('0000789019');
  });

  it('resolves a name that matches a registry title verbatim', async () => {
    expect((await resolveOne('Beacon Financial Corp')).cik).toBe('0001108134');
  });

  it('resolves a numeric query as a CIK', async () => {
    expect((await resolveOne('789019')).cik).toBe('0000789019');
  });

  it('returns an empty array when nothing matches', async () => {
    expect(await getEdgarApiService().resolveCik('zzzzzzzz not a company', scope())).toEqual([]);
  });

  it('resolves an exact hit alone, without the prefix hits behind it (#155)', async () => {
    // 'toro co' matches TORO CO exactly, and TORO CORP. plus the committed former
    // name 'toro combineco, inc.' only by prefix — a weaker tier, so not ambiguity.
    expect(await resolveCiks('Toro Co')).toEqual(['0000737758']);
  });

  // --- Best-tier resolution (#155) ---

  it.each([
    // Exact once the registry's terminal suffix (and a comma before it) is dropped.
    ['Apple', '0000320193', 'Apple Inc.'],
    ['Itron', '0000780571', 'ITRON, INC.'],
    ['Southern', '0000092122', 'SOUTHERN CO'],
    // The only prefix hit; Consensus Cloud Solutions merely contains the query.
    ['Sensus', '0001494891', 'Sensus Healthcare, Inc.'],
  ])(
    'resolves %s within its best tier rather than listing weaker hits',
    async (query, cik, name) => {
      const match = await resolveOne(query);
      expect(match.cik).toBe(cik);
      expect(match.name).toBe(name);
    },
  );

  it('lists the CIKs sharing the winning tier, without the tiers below it (#155)', async () => {
    // Two current prefix hits, plus the former names 'pineapple energy inc.' and
    // 'pineapple holdings, inc.' (CIK 22701) at the same tier; MAUI LAND & PINEAPPLE
    // only contains the query and stays out.
    expect(await resolveCiks('Pineapple')).toEqual(['0001938109', '0001710495', '0000022701']);
  });

  it('returns every candidate of the winning tier, in registry order (#229)', async () => {
    // Seven current prefix hits; the cut that kept the first five is gone, so a consumer's
    // own cut (10) and count see the whole tier.
    expect(await resolveCiks('Core')).toEqual([
      '0001856525',
      '0001710366',
      '0001839341',
      '0001958086',
      '0001026655',
      '0001853599',
      '0001649009',
    ]);
  });

  it('keeps two suffix variants that both drop to the query ambiguous (#155)', async () => {
    // Dropping a suffix compares the registry name with the query as typed, so the
    // two registrants tie rather than one bucket winning.
    expect(await resolveCiks('Blue Owl Capital')).toEqual(['0001823945', '0001655888']);
    expect(await resolveCiks('Fluent')).toEqual(['0001460329', '0001758124']);
  });

  it('lets a former name tie a current one but never outrank it (#155)', async () => {
    // 'travelers inc' (a former name of CIK 831001) is exact once its suffix drops;
    // TRAVELERS COMPANIES, INC. is only a prefix hit. The current holder still wins
    // the tier choice, the former name joins as a tie, and current names list first.
    expect(await resolveCiks('Travelers')).toEqual(['0000086312', '0000831001']);
  });

  it('resolves a name only a former name matches (#155)', async () => {
    const match = await resolveOne('Facebook Inc');
    expect(match.cik).toBe('0001326801');
    expect(match.ticker).toBeUndefined();
  });

  it('drops plc and lp for a bare query, like the four buckets (#155)', async () => {
    // BARCLAYS PLC and Sunoco LP are exact once their suffix drops; BARCLAYS BANK PLC
    // and SunocoCorp LLC stay prefix hits.
    expect(await resolveCiks('Barclays')).toEqual(['0000312069']);
    expect(await resolveCiks('Sunoco')).toEqual(['0001552275']);
  });

  it('ties registrants whose suffixes fall in different sets (#155)', async () => {
    // `ltd` and `plc` both drop for a bare query, so neither registrant wins silently.
    expect(await resolveCiks('Rio Tinto')).toEqual(['0000887028', '0000863064']);
  });

  it('never drops the query suffix or merges plc into a bucket (#155)', async () => {
    expect(await resolveCiks('Rio Tinto plc')).toEqual(['0000863064']);
    expect(await resolveCiks('Rio Tinto Limited')).toEqual(['0000887028']);
  });

  // --- Corporate-suffix normalization (#107) ---

  it('resolves a spelled-out suffix to the abbreviated registry title (#107)', async () => {
    const match = await resolveOne('Beacon Financial Corporation');
    expect(match.cik).toBe('0001108134');
    expect(match.ticker).toBe('BBT');
  });

  it('leaves the already-matching suffix form resolving exactly as before (#107)', async () => {
    expect(await resolveCiks('Beacon Financial Corp')).toEqual(['0001108134']);
  });

  it('keeps the co/company and corp/corporation buckets distinct (#107)', async () => {
    expect(await resolveCiks('Toro Company')).toEqual(['0000737758']);
    expect(await resolveCiks('Toro Corporation')).toEqual(['0001941131']);
  });

  it('keeps the inc/incorporated and corp/corporation buckets distinct (#107)', async () => {
    expect(await resolveCiks('Blue Owl Capital Inc')).toEqual(['0001823945']);
    expect(await resolveCiks('Blue Owl Capital Corp')).toEqual(['0001655888']);
    // The Fluent pair shares a base name across the same two buckets.
    expect(await resolveCiks('Fluent Corp')).toEqual(['0001758124']);
  });

  it('strips a trailing period from the registry suffix token (#107)', async () => {
    expect(await resolveCiks('Society Pass Inc')).toEqual(['0001817511']);
  });

  it('does not rewrite a long-form suffix word sitting mid-name (#107)', async () => {
    // Both titles carry Company/Corporation mid-name and end in `Inc.`; a query
    // ending in the mid-name word must not exact-match them through it.
    expect(await resolveCiks('American Water Works Corporation')).toEqual([]);
    expect(await resolveCiks('Precision Optics Company')).toEqual([]);
    // The actual terminal suffix still resolves.
    expect(await resolveCiks('American Water Works Company, Incorporated')).toEqual(['0001410636']);
  });

  it('reads the suffix of a name SEC ends with a tag only without the tag (#107, #352)', async () => {
    // 'ltd./adr' is not a recognized suffix token, so no exact tier meets `Limited`; the
    // word-order tier compares the name without `/ADR`, and keeps the query's own suffix.
    expect(await resolveCiks('Sanrio Company, Ltd./ADR')).toEqual(['0001584273']);
    expect(await resolveCiks('Sanrio Company, Limited')).toEqual(['0001584273']);
    expect(await resolveCiks('Sanrio Company, Inc.')).toEqual([]);
  });

  // --- Dotted share-class tickers (#110) ---

  it('resolves a dotted share-class ticker via the hyphenated registry form (#110)', async () => {
    expect((await resolveOne('BRK.B')).cik).toBe('0001067983');
    expect((await resolveOne('BF.B')).cik).toBe('0000014693');
  });

  it('leaves the hyphenated form resolving on the exact lookup (#110)', async () => {
    expect((await resolveOne('BRK-B')).cik).toBe('0001067983');
  });

  it('keeps a dotted ticker that resolves in neither form a no-match (#110)', async () => {
    expect(await getEdgarApiService().resolveCik('ZZZZ.Q', scope())).toEqual([]);
  });

  it('keeps the name passes ahead of the dotted ticker fallback (#110)', async () => {
    // A name containing a literal '.' still resolves by name, not by substitution.
    expect(await resolveCiks('Fluent, Inc.')).toEqual(['0001460329']);
  });

  // --- Commas, periods, and apostrophes (#210) ---

  it.each([
    ['QXO Inc', '0001236275'],
    ['U.S. Bancorp', '0000036104'],
    // A former name of 0001885408, `jeffs' brands ltd`: the fold reaches former names too.
    ['Jeffs Brands', '0001885408'],
    ['Jeffs’ Brands', '0001885408'],
    ['Macys', '0000794367'],
    ['Macy’s', '0000794367'],
    ['Fluent Inc', '0001460329'],
  ])(
    'resolves %s once commas, periods, and apostrophes leave both sides (#210)',
    async (query, cik) => {
      expect(await resolveCiks(query)).toEqual([cik]);
    },
  );

  it('resolves a title equal once folded ahead of another registrant matching as written (#210)', async () => {
    // As written, BLACKROCK INCOME TRUST, INC. starts with 'blackrock inc' and H&R BLOCK INC
    // contains 'block inc'; BlackRock, Inc. and Block, Inc. equal each query once folded.
    expect(await resolveCiks('BlackRock Inc')).toEqual(['0002012383']);
    expect(await resolveCiks('Block Inc')).toEqual(['0001512673']);
  });

  it('ranks a match exact as written ahead of one exact only once folded (#210)', async () => {
    // S&P Global's former name 'mcgraw hill inc' (0000064040) equals the title once folded.
    expect(await resolveCiks('McGraw Hill, Inc.')).toEqual(['0001951070']);
  });

  it('lists a current registrant first when it now ties a former name (#210)', async () => {
    // Each query equals a former name as written and the current title once folded; a
    // former name never outranks a current one (#155), so both list, current first.
    expect(await resolveCiks('McGraw Hill Inc')).toEqual(['0001951070', '0000064040']);
    expect(await resolveCiks('energizer holdings inc')).toEqual(['0001632790', '0001096752']);
  });

  it('accepts a spelled-out suffix once folded (#210)', async () => {
    // 'meta platforms inc' and 'qxo inc' read as 'incorporated' once their suffix expands.
    expect(await resolveCiks('Meta Platforms Incorporated')).toEqual(['0001326801']);
    expect(await resolveCiks('QXO Incorporated')).toEqual(['0001236275']);
  });

  it('resolves a folded title minus its suffix ahead of a folded prefix hit (#210)', async () => {
    // 'us gold' is U.S. GOLD CORP. once folded and its suffix drops; U.S. GoldMining Inc.
    // only starts with it.
    expect(await resolveCiks('US Gold')).toEqual(['0000027093']);
  });

  it('keeps the substring tier as written (#210)', async () => {
    // Embassy Bancorp, Inc. contains 'sy bancorp inc' once folded, not 's.y. bancorp inc'; the
    // query reaches Stock Yards' former name 's y bancorp inc' once its initials join (#219).
    expect(await resolveCiks('S.Y. Bancorp Inc')).toEqual(['0000835324']);
  });

  it.each([
    ['QXO, Inc.', '0001236275'],
    ['US BANCORP \\DE\\', '0000036104'],
    ['ENERGIZER HOLDINGS, INC.', '0001632790'],
    ['BLACKROCK INCOME TRUST, INC.', '0000832327'],
    ['H&R BLOCK INC', '0000012659'],
    ['Block, Inc.', '0001512673'],
    ["Macy's, Inc.", '0000794367'],
    ['Embassy Bancorp, Inc.', '0001449794'],
    ['Toro Corp.', '0001941131'],
  ])(
    'resolves %s, typed as the registry lists it, to its own CIK alone (#210)',
    async (query, cik) => {
      expect(await resolveCiks(query)).toEqual([cik]);
    },
  );

  // --- Whitespace runs and spaced initials (#219) ---

  it.each([
    ['JM Smucker', '0000091419'],
    ['J.M. Smucker', '0000091419'],
    ['J. M. Smucker', '0000091419'],
    ['J M Smucker', '0000091419'],
    ['Hunt JB Transport Services', '0000728535'],
    ['WP Carey', '0001025378'],
    ['W.P. Carey', '0001025378'],
  ])('resolves %s to a title that spaces its initials (#219)', async (query, cik) => {
    expect(await resolveCiks(query)).toEqual([cik]);
  });

  it('matches the start of a title once its initials join, ending at a word (#219)', async () => {
    // HUNT J B TRANSPORT SERVICES INC reads 'hunt jb transport services inc' once joined.
    expect(await resolveCiks('Hunt JB Transport')).toEqual(['0000728535']);
  });

  it('resolves a former name with a double space typed single-spaced (#219)', async () => {
    // 'forgent networks  inc', a former name of ASURE SOFTWARE INC.
    expect(await resolveCiks('Forgent Networks Inc')).toEqual(['0000884144']);
    expect(await resolveCiks('forgent networks  inc')).toEqual(['0000884144']);
  });

  it('collapses a whitespace run in the query (#219)', async () => {
    expect(await resolveCiks('Blue Owl  Capital Inc')).toEqual(['0001823945']);
  });

  it('lists the current registrant first for a former name it equals once joined (#219)', async () => {
    // The former name matches as written; U.S. GOLD CORP. matches once its initials join. A
    // former name never outranks a current one (#155), so both list, current first.
    expect(await resolveCiks('u s gold corp')).toEqual(['0000027093', '0000314203']);
  });

  it.each(['.', ',', "'", '..'])(
    'fails %s, a query with no letter or digit, as no match (#219)',
    async (query) => {
      expect(await getEdgarApiService().resolveCik(query, scope())).toEqual([]);
    },
  );

  // --- Word boundaries on the prefix and substring tiers (#218) ---

  it.each([['SY Bancorp, Inc.'], ['SY Bancorp']])(
    'resolves %s to Stock Yards, not to Embassy Bancorp around it (#218)',
    async (query) => {
      // 'embassy bancorp, inc.' contains the query inside 'embassy'; Stock Yards' former name
      // 's y bancorp inc' (0000835324) equals it once its initials join.
      expect(await resolveCiks(query)).toEqual(['0000835324']);
    },
  );

  it.each([
    ['helix acquisition corp ii', '0001869105'],
    ['plum acquisition corp i', '0001840317'],
    ['bleichroeder acquisition corp i', '0002028707'],
  ])(
    'resolves %s to its former holder alone, not a later SPAC extending its last word (#218)',
    async (query, cik) => {
      // 'helix acquisition corp iii' starts with 'helix acquisition corp ii' mid-word.
      expect(await resolveCiks(query)).toEqual([cik]);
    },
  );

  it('keeps a SPAC former name typed with its period beside the title containing it (#218)', async () => {
    // 'helix acquisition corp. iii' contains 'helix acquisition corp. ii' as written, from its
    // first word; the former name equals the query as written and joins the tie (#155).
    // The exact former name leads the title that only holds it.
    expect(await resolveCiks('Helix Acquisition Corp. II')).toEqual(['0001869105', '0002099656']);
  });

  it('lists an exact former name ahead of current names that only hold it inside them', async () => {
    // A consumer shows ten candidates; the live file has ten current names holding "Square".
    expect((await resolveCiks('Square'))[0]).toBe('0001512673');
  });

  it('no longer reaches a title holding a delisted symbol mid-word (#218)', async () => {
    // MRO has no registry row; 'permrock royalty trust' holds 'mro' inside 'permrock'.
    expect(await getEdgarApiService().resolveCik('MRO', scope())).toEqual([]);
    expect(await resolveCiks('PermRock')).toEqual(['0001724009']);
  });

  it.each([
    ['Berkshire Hath', '0001067983'],
    ['Microso', '0000789019'],
  ])(
    'resolves %s, a query ending mid-word that the title contains as written (#218)',
    async (query, cik) => {
      expect(await resolveCiks(query)).toEqual([cik]);
    },
  );

  // --- What the #235 readings leave alone ---

  it.each([
    ['RIO', '0000863064', 'RIO'],
    ['SHEL', '0001306965', 'SHEL'],
    // Balchem's own symbol, though it spells Brunswick's BC-PC run together.
    ['BCPC', '0000009326', 'BCPC'],
    // The one dotted symbol the file lists, answered by the exact lookup.
    ['ALDF.U', '0002031561', 'ALDF.U'],
    // A trailing period carries no venue code, and lowercase input takes no reading.
    ['B.P.', '0000313807', 'BP'],
    ['b.p', '0000313807', 'BP'],
  ])('resolves %s as it always has, with no reading (#235)', async (query, cik, ticker) => {
    const match = await resolveOne(query);
    expect(match.cik).toBe(cik);
    expect(match.ticker).toBe(ticker);
    expect(match).not.toHaveProperty('reading');
  });

  it.each([
    ['BRK.A', 'BRK-A'],
    ['JPM.PK', 'JPM-PK'],
    // PA is also a venue code; the dotted-class lookup answers first.
    ['MS.PA', 'MS-PA'],
  ])(
    'keeps the dotted-class answer for %s, with no reading (#110, #235)',
    async (query, ticker) => {
      const match = await resolveOne(query);
      expect(match.ticker).toBe(ticker);
      expect(match).not.toHaveProperty('reading');
    },
  );

  it('keeps the name passes for a root typed in mixed or lower case (#235)', async () => {
    // ANG and OAK are listed only as classes (ANG-PD, OAK-PA, OAK-PB); typed this way they are
    // names: `Ang` starts a word of each title and former name listed, `oak` ends the first word
    // of two titles.
    expect(await resolveCiks('Ang')).toEqual([
      '0001865200',
      '0001275187',
      '0001766478',
      '0001705110',
      '0001601485',
      '0001973832',
      '0001905688',
    ]);
    expect(await resolveCiks('oak')).toEqual(['0001431567', '0001865429']);
  });

  // --- Ticker spellings EDGAR does not list (#235) ---

  it.each([
    ['UEC.N', '0001334933', 'UEC', 'UEC.N read as UEC (URANIUM ENERGY CORP)'],
    ['CMCL.N', '0000766011', 'CMCL', 'CMCL.N read as CMCL (Caledonia Mining Corp Plc)'],
    // The rest is a dotted class, which the dotted-class lookup reads.
    [
      'BIP.PA.N',
      '0001406234',
      'BIP-PA',
      'BIP.PA.N read as BIP-PA (Brookfield Infrastructure Partners L.P.)',
    ],
    ['BRK.B.N', '0001067983', 'BRK-B', 'BRK.B.N read as BRK-B (BERKSHIRE HATHAWAY INC)'],
    // The period fold read these as GSK plc, Sunoco LP, and a list holding Citigroup.
    ['GS.K', '0000886982', 'GS', 'GS.K read as GS (GOLDMAN SACHS GROUP INC)'],
    ['SU.N', '0000311337', 'SU', 'SU.N read as SU (SUNCOR ENERGY INC)'],
    ['C.N', '0000831001', 'C', 'C.N read as C (CITIGROUP INC)'],
    // The accepted cost: P is a venue code, so B.P is Barrick's B, while B.P. and b.p stay BP.
    ['B.P', '0000756894', 'B', 'B.P read as B (BARRICK MINING CORP)'],
  ])(
    'reads %s, a listed symbol and a US venue code, as the symbol (#235)',
    async (query, cik, ticker, reading) => {
      const match = await resolveOne(query);
      expect(match).toMatchObject({ cik, ticker, reading });
    },
  );

  it.each([
    ['CFGPH', '0000759944', 'CFG-PH', 'CFGPH read as CFG-PH (CITIZENS FINANCIAL GROUP INC/RI)'],
    ['PCGPRE', '0001004980', 'PCG-PE', 'PCGPRE read as PCG-PE (PG&E Corp)'],
    [
      'CHMIPRB',
      '0001571776',
      'CHMI-PB',
      'CHMIPRB read as CHMI-PB (Cherry Hill Mortgage Investment Corp)',
    ],
    ['RFPF', '0001281761', 'RF-PF', 'RFPF read as RF-PF (REGIONS FINANCIAL CORP)'],
  ])(
    'reads %s, a preferred class run together, as the listed class (#235)',
    async (query, cik, ticker, reading) => {
      const match = await resolveOne(query);
      expect(match).toMatchObject({ cik, ticker, reading });
    },
  );

  it.each([
    ['GLOP', '0001598655', 'GLOP read as GasLog Partners LP (GLOP-PA, GLOP-PB, GLOP-PC)'],
    ['TRTN', '0001660734', 'TRTN read as Triton International Ltd (TRTN-PA, TRTN-PB, TRTN-PG)'],
    ['BRK', '0001067983', 'BRK read as BERKSHIRE HATHAWAY INC (BRK-A, BRK-B)'],
    // The substring tier read BF as the former name `bfi canada income fund`.
    ['BF', '0000014693', 'BF read as BROWN FORMAN CORP (BF-A, BF-B)'],
    // The substring tier listed seven companies for ANG.
    ['ANG', '0001039828', 'ANG read as American National Group Inc. (ANG-PD)'],
  ])(
    'reads %s, a root listed only as classes, as their company (#235)',
    async (query, cik, reading) => {
      const match = await resolveOne(query);
      expect(match).toMatchObject({ cik, reading });
    },
  );

  it('answers a root with the company’s own preferred listing (#235)', async () => {
    // Berkshire's rows list BRK-B first; the root reads as the company, not one class.
    expect(await resolveOne('BRK')).toMatchObject({
      ticker: 'BRK-B',
      name: 'BERKSHIRE HATHAWAY INC',
    });
  });

  it.each(['7203.T', 'VOD.L', 'ROSN.ME', 'RIO.T'])(
    'answers %s, a non-US listing, with no match (#235)',
    async (query) => {
      // RIO.T reached Riot Platforms through the prefix tier; RIO itself still resolves.
      expect(await getEdgarApiService().resolveCik(query, scope())).toEqual([]);
    },
  );

  it.each(['uec.n', 'cfgph', 'glop'])(
    'takes no reading for %s, which is not typed in uppercase (#235)',
    async (query) => {
      expect(await getEdgarApiService().resolveCik(query, scope())).toEqual([]);
    },
  );

  it('leaves a venue spelling not typed in uppercase to the period fold (#235)', async () => {
    // `gs.k` folds to `gsk`, GSK plc minus its suffix.
    const match = await resolveOne('Gs.k');
    expect(match.cik).toBe('0001131399');
    expect(match).not.toHaveProperty('reading');
  });

  // --- Former tickers (#237) ---

  it.each([
    [
      'AMRK',
      '0001591588',
      'GOLD',
      "AMRK read as a former ticker of Gold.com, Inc. (GOLD, CIK 0001591588) as late as 2025-12 in SEC's ticker file",
    ],
    [
      'BLDE',
      '0001779128',
      'SRTA',
      "BLDE read as a former ticker of Strata Critical Medical, Inc. (SRTA, CIK 0001779128) as late as 2025-08 in SEC's ticker file",
    ],
  ])(
    'resolves %s, a symbol the file no longer lists, to its holder under its current listing (#237)',
    async (query, cik, ticker, reading) => {
      expect(await resolveOne(query)).toEqual({
        cik,
        ticker,
        name: expect.any(String),
        reading,
      });
    },
  );

  it('reads an uppercase former ticker ahead of the name passes, which named another company (#237)', async () => {
    // The name passes read BK as BK Technologies Corp by prefix.
    expect(await resolveOne('BK')).toMatchObject({
      cik: '0001390777',
      ticker: 'BNY',
      reading:
        "BK read as a former ticker of Bank of New York Mellon Corp (BNY, CIK 0001390777) as late as 2026-04 in SEC's ticker file",
    });
  });

  it('keeps a current name the uppercase input matches exactly ahead of a former ticker (#237)', async () => {
    // CHUBB is CommerceHub's former ticker, and Chubb Ltd's name with its suffix left off.
    const match = await resolveOne('CHUBB');
    expect(match.cik).toBe('0000896159');
    expect(match).not.toHaveProperty('reading');
  });

  it('keeps the one company the name passes find ahead of a former ticker whose holder is unlisted (#237)', async () => {
    // DINE was REWARDS NETWORK INC's ticker; the prefix tier finds only Dine Brands Global.
    // The reading says which of the two answered.
    expect(await resolveOne('DINE')).toMatchObject({
      cik: '0000049754',
      reading:
        'DINE read as part of the name Dine Brands Global, Inc. (DIN, CIK 0000049754), not as the former ticker of REWARDS NETWORK INC (CIK 0000078536)',
    });
  });

  it('reads a former ticker as its holder, not as a listed company with it inside its name (#237)', async () => {
    // The letters start a word of Exascale Labs' name and are no word of it.
    expect(await resolveOne('EXAS')).toMatchObject({
      cik: '0001124140',
      reading:
        "EXAS read as a former ticker of EXACT SCIENCES CORP (CIK 0001124140) as late as 2026-03 in SEC's ticker file",
    });
  });

  it('reads a former ticker as its holder, not as a company once named with it inside (#237)', async () => {
    expect(await resolveOne('KED')).toMatchObject({
      cik: '0001363890',
      name: 'KAYNE ANDERSON ENERGY DEVELOPMENT CO',
    });
  });

  it('keeps the name passes ahead of a former ticker typed in lowercase (#237)', async () => {
    const match = await resolveOne('bk');
    expect(match.cik).toBe('0000002186');
    expect(match).not.toHaveProperty('reading');
  });

  it('reads a former ticker not typed in uppercase once the name passes miss (#237)', async () => {
    expect(await resolveOne('amrk')).toMatchObject({
      cik: '0001591588',
      reading:
        "amrk read as a former ticker of Gold.com, Inc. (GOLD, CIK 0001591588) as late as 2025-12 in SEC's ticker file",
    });
  });

  it('resolves a former ticker of several holders to the most recent, naming the rest (#237)', async () => {
    // The name passes listed Strata Critical Medical beside former names starting with `str`.
    const match = await resolveOne('STR');
    expect(match).toEqual({
      cik: '0001949543',
      name: 'Sitio Royalties Corp.',
      reading:
        "STR read as a former ticker of Sitio Royalties Corp. (CIK 0001949543) as late as 2025-08 in SEC's ticker file; earlier the ticker of Sitio Royalties Corp. (CIK 0001703785) as late as 2023-01 and of DOMINION QUESTAR CORP (CIK 0000751652) as late as 2020-05",
    });
  });

  it.each([
    [
      'XOM',
      '0002115436',
      "XOM was earlier the ticker of EXXON MOBIL CORP (CIK 0000034088) as late as 2026-04 in SEC's ticker file",
    ],
    [
      'VJET',
      '0001716621',
      "VJET was earlier the ticker of voxeljet AG (CIK 0001582581) as late as 2024-04 in SEC's ticker file",
    ],
  ])(
    'keeps the current holder of %s, a symbol with an earlier holder, and names that holder (#237)',
    async (query, cik, reading) => {
      expect(await resolveOne(query)).toMatchObject({ cik, ticker: query, reading });
    },
  );

  it('names the earlier holder whatever the case the listed symbol is typed in (#237)', async () => {
    expect((await resolveOne('xom')).reading).toBe(
      "XOM was earlier the ticker of EXXON MOBIL CORP (CIK 0000034088) as late as 2026-04 in SEC's ticker file",
    );
  });

  it('reads the dotted spelling of a hyphenated former class (#237)', async () => {
    // PB is no US venue code, so no ticker-spelling reading applies.
    expect(await resolveOne('AAIC.PB')).toMatchObject({
      cik: '0001209028',
      name: 'Arlington Asset Investment Corp.',
      reading:
        "AAIC.PB read as a former ticker of Arlington Asset Investment Corp. (CIK 0001209028) as late as 2023-12 in SEC's ticker file",
    });
  });

  it.each([
    ['MSFT', 'MSFT'],
    ['BRK.B', 'BRK-B'],
    ['BRK-B', 'BRK-B'],
  ])(
    'resolves %s, a listed symbol with no earlier holder, with no reading (#110, #237)',
    async (query, ticker) => {
      const match = await resolveOne(query);
      expect(match.ticker).toBe(ticker);
      expect(match).not.toHaveProperty('reading');
    },
  );

  it('sends no request for a former ticker beyond the ticker files (#237)', async () => {
    await resolveOne('AMRK');
    await resolveOne('XOM');
    const urls = vi.mocked(globalThis.fetch).mock.calls.map(([url]) => String(url));
    expect(urls.length).toBe(2);
    expect(urls.every((url) => url.includes('company_tickers'))).toBe(true);
  });

  // --- Word order (#236) ---

  it.each([
    ['Charles Schwab', '0000316709'],
    ['Charles Schwab Corp', '0000316709'],
    ['Charles Schwab Corporation', '0000316709'],
    ['charles schwab', '0000316709'],
    ['JB Hunt Transport Services', '0000728535'],
    ['J.B. Hunt Transport Services, Inc.', '0000728535'],
  ])(
    'resolves %s, a registry name with its words reordered, once tiers 0–4 miss (#236)',
    async (query, cik) => {
      expect(await resolveCiks(query)).toEqual([cik]);
    },
  );

  it('ties suffix variants of one reordered name, as the exact tiers do (#155, #236)', async () => {
    expect(await resolveCiks('Capital Owl Blue')).toEqual(['0001823945', '0001655888']);
    expect(await resolveCiks('Tinto Rio')).toEqual(['0000887028', '0000863064']);
  });

  it('keeps the query’s own suffix in the word-order tier (#107, #236)', async () => {
    // SCHWAB CHARLES CORP sits in the corp bucket, never the inc one.
    expect(await resolveCiks('Charles Schwab Inc')).toEqual([]);
    expect(await resolveCiks('Tinto Rio plc')).toEqual(['0000863064']);
  });

  it('reaches a former name only when no current name reorders to the query (#155, #236)', async () => {
    // `travelers group inc` is a former name of Citigroup.
    const match = await resolveOne('Group Travelers');
    expect(match.cik).toBe('0000831001');
    expect(match.ticker).toBeUndefined();
  });

  it('leaves an answer tiers 0–4 give unchanged (#236)', async () => {
    // The prefix tier answers `Schwab Charles`; the exact tier `Hunt J B Transport Services`.
    expect(await resolveCiks('Schwab Charles')).toEqual(['0000316709']);
    expect(await resolveCiks('Hunt J B Transport Services')).toEqual(['0000728535']);
  });

  // `Corp Charles Schwab` moves the suffix off the end, where only a terminal one normalizes.
  it.each(['Schwabcharles', 'Schwab Charles Hunt', 'Corp Charles Schwab'])(
    'finds nothing for %s, which no registry name’s words make up (#236)',
    async (query) => {
      expect(await getEdgarApiService().resolveCik(query, scope())).toEqual([]);
    },
  );

  it('sends no request for a word-order match beyond the ticker files (#236)', async () => {
    await resolveOne('Charles Schwab');
    const urls = vi.mocked(globalThis.fetch).mock.calls.map(([url]) => String(url));
    expect(urls.length).toBe(2);
    expect(urls.every((url) => url.includes('company_tickers'))).toBe(true);
  });

  // --- Hyphenated names and leading "The" (#326) ---

  it.each([
    ['Coca-Cola', '0000021344'],
    ['Coca-Cola Company', '0000021344'],
    ['The Coca-Cola Company', '0000021344'],
    ['Colgate-Palmolive', '0000021665'],
    ['Kimberly-Clark', '0000055785'],
    ['The Home Depot', '0000354950'],
    ['The Gap', '0000039911'],
    ['The Travelers Companies', '0000086312'],
    ['The Goldman Sachs Group', '0000886982'],
  ])(
    'resolves %s to the SEC title listed without hyphens or leading "The" (#326)',
    async (query, cik) => {
      expect(await resolveCiks(query)).toEqual([cik]);
    },
  );

  it('inherits hyphen and leading-"The" folding in the word-order tier (#236, #326)', async () => {
    expect(await resolveCiks('The Charles Schwab')).toEqual(['0000316709']);
    expect(await resolveCiks('The Charles Schwab Corp')).toEqual(['0000316709']);
    expect(await resolveCiks('Cola-Coca')).toEqual(['0000021344']);
  });

  it('keeps hyphenated queries against hyphenated titles resolving as before (#326)', async () => {
    expect(await resolveCiks('Coca-Cola Consolidated')).toEqual(['0000317540']);
    expect(await resolveCiks('Coca-Cola Europacific Partners')).toEqual(['0001650107']);
  });

  it('keeps listed-symbol fast paths for BRK-B, BRK.B, COKE, and KO unchanged (#110, #326)', async () => {
    expect(await resolveOne('BRK-B')).toMatchObject({ cik: '0001067983', ticker: 'BRK-B' });
    expect(await resolveOne('BRK.B')).toMatchObject({ cik: '0001067983', ticker: 'BRK-B' });
    expect(await resolveOne('COKE')).toMatchObject({ cik: '0000317540', ticker: 'COKE' });
    expect(await resolveOne('KO')).toMatchObject({ cik: '0000021344', ticker: 'KO' });
  });

  it('lists current Ingersoll Rand ahead of former Ingersoll-Rand plc for bare Ingersoll-Rand, while preserving Ingersoll Rand and Ingersoll-Rand plc (#155, #326)', async () => {
    expect(await resolveCiks('Ingersoll-Rand')).toEqual(['0001699150', '0001466258']);
    expect(await resolveCiks('Ingersoll Rand')).toEqual(['0001699150']);
    expect(await resolveCiks('Ingersoll-Rand plc')).toEqual(['0001466258']);
  });

  it('surfaces Walmart’s former "wal mart stores inc" beside GJO for Wal-Mart without matching Walmart Inc. (#326)', async () => {
    expect(await resolveCiks('Wal-Mart')).toEqual(['0001340909', '0000104169']);
    expect(await resolveCiks('Walmart')).toEqual(['0000104169']);
    // Without the hyphenated trust or former name, a hyphenated query never joins into one word.
    stubRegistryFetch([{ cik_str: 104169, ticker: 'WMT', title: 'Walmart Inc.' }]);
    initEdgarApiService();
    const matches = await getEdgarApiService().resolveCik('Wal-Mart', scope());
    const ciks = (Array.isArray(matches) ? matches : [matches]).map((m) => m.cik);
    // Only the committed former name `wal mart stores inc` (ticker undefined) matches, not Walmart Inc.
    expect(ciks).toEqual(['0000104169']);
    expect((Array.isArray(matches) ? matches[0] : matches)?.ticker).toBeUndefined();
  });

  it('ties two synthetic registrants differing only by a hyphen in folded comparison while keeping Tier 0 exact (#326)', async () => {
    stubRegistryFetch([
      { cik_str: 9000001, ticker: 'ACMN', title: 'ACME-NOVA, INC.' },
      { cik_str: 9000002, ticker: 'ACNV', title: 'ACME NOVA, INC.' },
    ]);
    initEdgarApiService();
    // Both reach Tier 1 (folded) when the comma or leading "The" keeps Tier 0 from matching.
    expect(await resolveCiks('Acme-Nova Inc')).toEqual(['0009000001', '0009000002']);
    expect(await resolveCiks('The Acme-Nova, Inc.')).toEqual(['0009000001', '0009000002']);
    // Exact as-written Tier 0 still picks the matching registrant alone.
    expect(await resolveCiks('ACME-NOVA, INC.')).toEqual(['0009000001']);
    expect(await resolveCiks('ACME NOVA, INC.')).toEqual(['0009000002']);
  });

  it('handles "The" edge cases, THE9, A.-B., and non-word-internal hyphens safely (#326)', async () => {
    // "The" alone never collapses to an empty string matching arbitrary registrants.
    const theMatches = await resolveCiks('The');
    expect(theMatches).not.toContain('0000354950');
    expect(theMatches).not.toContain('0000320193');
    // "The Inc" drops "the " to single-word "inc", which stripCompanySuffix never drops to empty.
    expect(await resolveCiks('The Inc')).toEqual([]);
    expect(await resolveCiks('The -')).toEqual([]);
    expect(await resolveCiks('The &')).toEqual([]);
    // Leading "the" must end at a space, never inside a token like THE9.
    expect(await resolveCiks('THE9')).toEqual(['0001296774']);
    expect(await resolveCiks('The9')).toEqual(['0001296774']);
    expect(await resolveCiks('The9 Ltd')).toEqual(['0001296774']);
    // Periods delete before hyphen folding, then initials join (`a.-b.` → `a b` → `ab`).
    expect(await resolveCiks('A.-B.')).toEqual(['0001605331']);
    // Leading, trailing, and double hyphens do not fold.
    expect(await resolveCiks('-foo')).toEqual([]);
    expect(await resolveCiks('foo-')).toEqual([]);
    expect(await resolveCiks('a--b')).toEqual([]);
  });

  it('sends no request beyond the ticker files for hyphenated and leading-"The" matches (#326)', async () => {
    for (const q of [
      'Coca-Cola',
      'Coca-Cola Company',
      'The Coca-Cola Company',
      'Colgate-Palmolive',
      'Kimberly-Clark',
      'The Home Depot',
    ]) {
      await resolveOne(q);
    }
    const urls = vi.mocked(globalThis.fetch).mock.calls.map(([url]) => String(url));
    expect(urls.length).toBe(2);
    expect(urls.every((url) => url.includes('company_tickers'))).toBe(true);
  });

  // --- Accents, "and" for "&", typographic dashes, and slashes (#334) ---

  it.each([
    ['Estée Lauder', '0001001250'],
    ['Telefónica', '0000814052'],
    ['Itaú Unibanco', '0001132597'],
    ['Turkcell İletişim Hizmetleri', '0001071321'],
    ['Turk Altın İşletmeleri', '0001532173'],
    ['Novo Nordisk A/S', '0000353278'],
    ['Johnson and Johnson', '0000200406'],
    ['AT and T', '0000732717'],
    ['AT & T', '0000732717'],
    ['H and R Block', '0000012659'],
    ['H & R Block', '0000012659'],
    ['PG and E', '0001004980'],
    ['Coca–Cola', '0000021344'],
    ['Macyʼs', '0000794367'],
    // The word-order tier compares the same forms.
    ['Electric and Pacific Gas', '0000075488'],
  ])('resolves %s to the title SEC writes in ASCII (#334)', async (query, cik) => {
    expect(await resolveCiks(query)).toEqual([cik]);
  });

  it.each([
    ['M/I Homes', '0000799292'],
    ['Cullen Frost', '0000039263'],
    ['Cullen/Frost Bankers, Inc.', '0000039263'],
    ['AT&T', '0000732717'],
    ['Johnson & Johnson', '0000200406'],
  ])('keeps the answer for %s, typed as SEC writes it (#334)', async (query, cik) => {
    expect(await resolveCiks(query)).toEqual([cik]);
  });

  it('lists M/I Homes ahead of a former name that starts the same once folded, for a bare M/I (#334)', async () => {
    // Both M/I HOMES, INC. and the former name `m i acquisitions, inc.` read as starting with `mi`.
    expect(await resolveCiks('M/I')).toEqual(['0000799292', '0001653558']);
  });

  it('reads a slash in a class ticker as it reads a period, in any case (#110, #334)', async () => {
    expect(await resolveOne('BRK/B')).toMatchObject({ cik: '0001067983', ticker: 'BRK-B' });
    expect(await resolveOne('brk/b')).toMatchObject({ cik: '0001067983', ticker: 'BRK-B' });
    expect(await resolveOne('BRK/B')).not.toHaveProperty('reading');
    expect(await resolveOne('BRK/B.N')).toMatchObject({
      ticker: 'BRK-B',
      reading: 'BRK/B.N read as BRK-B (BERKSHIRE HATHAWAY INC)',
    });
    expect(await getEdgarApiService().resolveCik('BRK/Z', scope())).toEqual([]);
  });

  it('never drops the state SEC tags a name with, though NV and CO read as suffixes (#155, #334)', async () => {
    stubRegistryFetch([
      { cik_str: 9000001, ticker: 'HBDE', title: 'ZYX HARBOR CORP/DE' },
      { cik_str: 9000002, ticker: 'HBNV', title: 'ZYX HARBOR CORP/NV' },
      { cik_str: 9000003, ticker: 'HBCO', title: 'ZYX HARBOR CORP/CO' },
    ]);
    initEdgarApiService();
    // Dropping `nv` or `co` would make those two exact and hide the Delaware registrant.
    const all = ['0009000001', '0009000002', '0009000003'];
    expect(await resolveCiks('Zyx Harbor Corp')).toEqual(all);
    expect(await resolveCiks('Zyx Harbor')).toEqual(all);
    expect(await resolveCiks('Harbor Zyx Corp')).toEqual(all);
    // Typed with the tag, each names its own registrant, with a slash or a space.
    expect(await resolveCiks('Zyx Harbor Corp/NV')).toEqual(['0009000002']);
    expect(await resolveCiks('Zyx Harbor Corp NV')).toEqual(['0009000002']);
    expect(await resolveCiks('Zyx Harbor Corp CO')).toEqual(['0009000003']);
  });

  it('keeps initials around an "&" in order in the word-order tier (#236, #334)', async () => {
    // `M&F` and `F&M` are different banks: transposed initials name no company here, however the
    // `&` is written, while the words around them still reorder.
    for (const query of ['M&F Bank Corp', 'M & F Bank', 'M and F Bank', 'R&H Block']) {
      expect(await getEdgarApiService().resolveCik(query, scope()), query).toEqual([]);
    }
    for (const query of ['Bank F&M', 'Bank F and M', 'Bank F & M Corp']) {
      expect(await resolveCiks(query), query).toEqual(['0000740806']);
    }
  });

  it('keeps "and" typed alone a substring search, and "The &" and `ü` for `ue` misses (#334)', async () => {
    // Former names holding a word that starts with `and` (`andersons inc`); no `&` name joins them.
    const anders = [
      '0000821026',
      '0001534675',
      '0001843714',
      '0001692787',
      '0001747172',
      '0001293613',
      '0001516912',
      '0000930245',
    ];
    expect(await resolveCiks('and')).toEqual(anders);
    expect(await resolveCiks('And')).toEqual(anders);
    expect(await resolveCiks('The &')).toEqual([]);
    expect(await resolveCiks('Lindt & Sprüngli')).toEqual([]);
  });

  it.each([
    ['ʼ', 'a modifier letter read as an apostrophe'],
    ['ʻ ʼ', 'two of them'],
    ['ͺ', 'a letter that is only an accent once decomposed'],
  ])('fails %s, %s, as no match rather than every name (#219, #334)', async (query) => {
    expect(await getEdgarApiService().resolveCik(query, scope())).toEqual([]);
  });

  // --- Names the ticker file used to list (#352) ---

  it.each([
    ['Twitter', '0001418091', 'TWITTER, INC.', '2023-02'],
    ['twitter inc', '0001418091', 'TWITTER, INC.', '2023-02'],
    ['TWITTER', '0001418091', 'TWITTER, INC.', '2023-02'],
    ['Rite Aid', '0000084129', 'RITE AID CORP', '2024-09'],
    ['Rite-Aid Corporation', '0000084129', 'RITE AID CORP', '2024-09'],
    // Without the tag SEC ends the name with.
    ['Aetna', '0001122304', 'AETNA INC /PA/', '2021-11'],
    ['Aetna Inc.', '0001122304', 'AETNA INC /PA/', '2021-11'],
    ['Edenred', '0001581671', 'Edenred/ADR', '2021-11'],
    [
      'Aiful Corp',
      '0001065199',
      'AIFUL CORP /FI',
      '2020-05 (the file kept long-delisted companies until 2020-05)',
    ],
    // With its words in another order, the tag dropped.
    ['C R Bard', '0000009892', 'BARD C R INC /NJ/', '2020-10'],
    ['C.R. Bard, Inc.', '0000009892', 'BARD C R INC /NJ/', '2020-10'],
  ])(
    'resolves %s, a delisted company’s name, to %s with the last month SEC listed it (#352)',
    async (query, cik, name, month) => {
      expect(await resolveOne(query)).toEqual({
        cik,
        name,
        listedAs: name,
        reading: `'${query}' read as ${name} (CIK ${cik}), listed in SEC's ticker file as late as ${month}`,
      });
    },
  );

  it('gives a company listed again since under another name its newest one (#352)', async () => {
    expect(await resolveOne('Kellogg')).toEqual({
      cik: '0000055067',
      name: 'KELLANOVA',
      listedAs: 'KELLOGG CO',
      reading:
        "'Kellogg' read as KELLANOVA (CIK 0000055067), listed as KELLOGG CO in SEC's ticker file as late as 2023-10",
    });
  });

  it('resolves the former name of a listed company to its current listing (#352)', async () => {
    expect(await resolveOne('LendingClub')).toEqual({
      cik: '0001409970',
      ticker: 'HAPN',
      name: 'Happen, Inc.',
      listedAs: 'LendingClub Corp',
      reading:
        "'LendingClub' read as Happen, Inc. (HAPN, CIK 0001409970), listed as LendingClub Corp in SEC's ticker file as late as 2026-04",
    });
  });

  it('names the company an unlisted match’s old ticker belongs to now (#352)', async () => {
    expect((await resolveOne('Google')).reading).toBe(
      "'Google' read as Google Inc. (CIK 0001288776), listed in SEC's ticker file as late as 2019-07 (the file kept long-delisted companies until 2020-05); GOOG is now the ticker of Alphabet Inc. (CIK 0001652044)",
    );
  });

  it.each(['Bed Bath & Beyond', 'bed bath and beyond', 'Bed Bath & Beyond Inc'])(
    'lists both companies SEC listed as %s, one by its current listing (#352)',
    async (query) => {
      const resolved = await getEdgarApiService().resolveCik(query, scope());
      expect(resolved).toEqual([
        expect.objectContaining({
          cik: '0001130713',
          name: 'NEIGHBORHOOD INTELLIGENCE, INC.',
          ticker: 'NXH',
        }),
        expect.objectContaining({ cik: '0000886158', name: 'BED BATH & BEYOND INC' }),
      ]);
    },
  );

  it('lists two companies of one former listed name (#352)', async () => {
    expect(await resolveCiks('Sitio Royalties')).toEqual(['0001949543', '0001703785']);
  });

  it('leaves a lowercase symbol a miss when its uppercase form is a listed ticker root (#352)', async () => {
    // BRK-A and BRK-B are listed; BRK, Inc. is another company, listed until 2020.
    expect(await getEdgarApiService().resolveCik('brk', scope())).toEqual([]);
    expect(await resolveCiks('BRK, Inc.')).toEqual(['0001532926']);
  });

  it('matches a former listed name whole, never by its start or a word inside it (#352)', async () => {
    for (const query of ['Twit', 'Bed Bath', 'Aid Corp', 'Twitter Holdings', 'Twitter Corp']) {
      expect(await getEdgarApiService().resolveCik(query, scope()), query).toEqual([]);
    }
  });

  it('keeps a listed name the query only starts ahead of a former listed name it is whole (#352)', async () => {
    const query = 'Brookfield Infrastructure';
    expect(await resolveCiks(query)).toEqual(['0001406234']);
    // The fallback alone answers another company, so it ran after the prefix tier.
    expect(await getEdgarApiService().resolveNameFallback(query, scope())).toMatchObject([
      { cik: '0001788348', listedAs: 'Brookfield Infrastructure Corp' },
    ]);
  });

  it.each([
    ['Health Net', '0000916085', 'HEALTH NET INC'],
    ['XL Group', '0000875159', 'XL GROUP LTD'],
    ['Varian', '0001079028', 'VARIAN INC'],
  ])(
    'answers %s with the company listed under that name on nameFallback: true, and defers to the entity index on nameFallback: false (#353)',
    async (query, cik, name) => {
      const match = await resolveOne(query);
      expect(match).toMatchObject({ cik, name, listedAs: name });
      expect(match.reading).toContain(`'${query}' read as ${name} (CIK ${cik})`);
      // With nameFallback: false (company_search / resolveFiler), tier-4 former listings defer to
      // EDGAR's entity index + resolveNameFallback so unlisted namesakes are consulted (#353).
      expect(
        await getEdgarApiService().resolveCik(query, scope(), { nameFallback: false }),
      ).toEqual([]);
    },
  );

  it('keeps a listed name the query is but for its tag ahead of a former listed one (#353)', async () => {
    expect((await resolveOne('Six Flags Entertainment Corp')).cik).toBe('0001999001');
    expect(
      await getEdgarApiService().resolveCik('Six Flags Entertainment Corp', scope(), {
        nameFallback: false,
      }),
    ).toMatchObject({ cik: '0001999001' });
    expect(await resolveCiks('Carnival')).toEqual(['0000815097', '0001125259']);
  });

  it('recognizes both open and closed /ADR and /FI tags in isForeignShareListing (#353)', () => {
    for (const listedAs of [
      'Edenred/ADR',
      'AIFUL CORP /FI',
      'AVI Ltd. / ADR',
      'BROTHER INDUSTRIES LTD/ADR/',
      'CHINA MOBILE LTD /ADR/',
      'CORPORACION MAPFRE SA /FI/',
      'EBARA CORP /ADR/',
    ]) {
      expect(isForeignShareListing({ cik: '0000000001', listedAs }), listedAs).toBe(true);
    }
    for (const listedAs of [
      'MACQUARIE/FIRST TRUST GLOBAL INFRASTR/UTIL DIV & INC FUND',
      'AETNA INC /PA/',
      undefined,
    ]) {
      expect(
        isForeignShareListing({
          cik: '0000000001',
          ...(listedAs !== undefined && { listedAs }),
        }),
        String(listedAs),
      ).toBe(false);
    }
  });

  it('defers /ADR and /FI former listings at SUBSTRING_TIER when nameFallback is false (#353)', async () => {
    const api = getEdgarApiService();
    // With nameFallback: false (company_search / resolveFiler), foreign-share /ADR and /FI shells
    // do not intercept before EDGAR's entity index.
    expect(await api.resolveCik('agc', scope(), { nameFallback: false })).toEqual([]);
    expect(await api.resolveCik('sharp', scope(), { nameFallback: false })).toEqual([]);
    // With nameFallback: true, the exact former listing still beats unrelated substring registrants.
    expect(await resolveOne('sharp')).toMatchObject({
      cik: '0000800840',
      listedAs: 'SHARP CORP /FI',
    });
    expect(await resolveOne('agc')).toMatchObject({
      cik: '0000007646',
      listedAs: 'AGC Inc./ADR',
    });
  });

  it('enriches currently listed exactFormer matches via byCik at SUBSTRING_TIER (#353)', async () => {
    const resolved = await getEdgarApiService().resolveCik('Global Technologies', scope());
    expect(resolved).toEqual([
      expect.objectContaining({
        cik: '0000932021',
        name: 'GLOBAL TECHNOLOGIES LTD',
        listedAs: 'GLOBAL TECHNOLOGIES LTD',
      }),
      expect.objectContaining({
        cik: '0001630212',
        name: 'CHG Global Holdings Corp',
        ticker: 'CHGA',
      }),
    ]);
  });

  it.each([
    ['0002115436', 'numeric padded CIK'],
    ['2115436', 'numeric bare CIK'],
    ['ExxonMobil Holdings Corp', 'exact company name'],
    ['Holdings ExxonMobil Corp', 'reordered company name'],
  ])(
    'attaches earlierHolderCik and earlierHolderReading without reading for %s (%s) (#359)',
    async (query) => {
      const match = await resolveOne(query);
      expect(match).toEqual({
        cik: '0002115436',
        ticker: 'XOM',
        name: 'ExxonMobil Holdings Corp',
        earlierHolderCik: '0000034088',
        earlierHolderReading:
          "XOM was earlier the ticker of EXXON MOBIL CORP (CIK 0000034088) as late as 2026-04 in SEC's ticker file",
      });
      expect(match.reading).toBeUndefined();
    },
  );

  it('leaves earlierHolderCik and earlierHolderReading absent on CIK/name lookups with no prior holder (#359)', async () => {
    for (const query of ['789019', 'MICROSOFT CORP']) {
      const match = await resolveOne(query);
      expect(match).toEqual({
        cik: '0000789019',
        ticker: 'MSFT',
        name: 'MICROSOFT CORP',
      });
    }
  });

  it('says a ticker typed as a word is not the company that word names', async () => {
    expect((await resolveOne('Ross')).reading).toBe(
      "'Ross' read as the ticker ROSS of BPGC Acquisition Corp., not as the name of ROSS STORES, INC. (ROST, CIK 0000745732)",
    );
    // Uppercase is a ticker, and a holder the word also names needs no note.
    expect((await resolveOne('ROSS')).reading).toBeUndefined();
    expect((await resolveOne('meta')).reading).toBeUndefined();
  });

  it('leaves the name fallback out when asked to, for a caller to run on its own (#352)', async () => {
    const api = getEdgarApiService();
    for (const query of ['Twitter', 'C R Bard', 'D.R. Horton']) {
      expect(await api.resolveCik(query, scope(), { nameFallback: false }), query).toEqual([]);
    }
    expect(await api.resolveCik('MSFT', scope(), { nameFallback: false })).toMatchObject({
      cik: '0000789019',
    });
    expect(await api.resolveNameFallback('Twitter', scope())).toMatchObject([
      { cik: '0001418091' },
    ]);
    for (const nothing of ['Zyzzyva Holdings', '.', 'brk', '7203.T']) {
      expect(await api.resolveNameFallback(nothing, scope()), nothing).toEqual([]);
    }
  });

  it('reads a former listed name whole before reordering a name listed today (#236, #352)', async () => {
    // First Community Corp is listed; Community First Inc, another company, used to be.
    expect(await resolveOne('Community First')).toMatchObject({
      cik: '0001179500',
      listedAs: 'COMMUNITY FIRST INC',
    });
    expect((await resolveOne('Community First Corp')).cik).toBe('0000932781');
  });

  it('reads a name listed today whole, but for its tag, before a former listed one (#352)', async () => {
    // SEC's file once listed BancFirst Corporation's trust preferred under another CIK.
    expect(await resolveOne('BancFirst Corporation')).toEqual({
      cik: '0000760498',
      ticker: 'BANF',
      name: 'BANCFIRST CORP /OK/',
    });
  });

  it('gives a CIK listed no more its last listed name (#352)', () => {
    const api = getEdgarApiService();
    expect(api.lastListedName('0000055067')).toBe('KELLANOVA');
    expect(api.lastListedName('0000000001')).toBeUndefined();
  });

  it('sends no request for a former listed name beyond the ticker files (#352)', async () => {
    await resolveOne('Twitter');
    const urls = vi.mocked(globalThis.fetch).mock.calls.map(([url]) => String(url));
    expect(urls.every((url) => url.includes('company_tickers'))).toBe(true);
    expect(urls.length).toBe(2);
  });

  it.each(['D.R. Horton', 'D R Horton', 'DR Horton, Inc.'])(
    'resolves %s, a listed name inverted before its state tag (#236, #352)',
    async (query) => {
      const match = await resolveOne(query);
      expect(match).toEqual({ cik: '0000882184', ticker: 'DHI', name: 'HORTON D R INC /DE/' });
    },
  );
});
