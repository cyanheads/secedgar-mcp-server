/**
 * @fileoverview Reads the XBRL facts of one filing: finds its instance, parses it as it arrives,
 * and reads the filer's labels beside it. Filings read before are answered from memory.
 * @module services/edgar/filing-facts
 */

import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { logger, requestContextService, withExtra } from '@cyanheads/mcp-ts-core/utils';
import { untilAborted } from './abort-waits.js';
import { CallScope } from './call-scope.js';
import { filingArchiveUrl, type getEdgarApiService } from './edgar-api-service.js';
import { type FilingMiss, locateFiling } from './filing-directories.js';
import { documentNamed, xbrlInstances } from './filing-documents.js';
import { failureFields } from './load-failure.js';
import { LruMap } from './lru-map.js';
import type { SubmissionsResponse } from './types.js';
import { type XbrlFact, XbrlInstanceParser } from './xbrl-instance.js';
import { type LabelLookup, linkbaseLabels, metaLinksLabels } from './xbrl-labels.js';
import { detached, UnreadableXmlError } from './xml-slices.js';

type EdgarApiService = ReturnType<typeof getEdgarApiService>;

/** One XBRL instance of a filing as read. SEC never changes a filing, so all of it is kept. */
export interface FilingFacts {
  /** The CIK whose archive directory served it, padded to 10 digits. */
  cik: string;
  companyName: string | undefined;
  /** In the order the document prints them. */
  facts: readonly XbrlFact[];
  filingDate: string | undefined;
  form: string | undefined;
  /** The instance's file name. */
  instance: string;
  /**
   * The filer's label for each tag, axis, and member that has one, by prefixed name. Undefined
   * when SEC could not serve them, and then the next call for the filing asks for them again.
   */
  labels: ReadonlyMap<string, string> | undefined;
  /** The listed file the labels come from, when the filing has one. */
  labelsFile: string | undefined;
  /** The filing's other instances. */
  others: string[];
}

/** Why {@link readFilingFacts} has no facts to give. */
export type FactsMiss =
  | FilingMiss
  | { ok: false; kind: 'no_xbrl'; cik: string }
  | { ok: false; kind: 'instance_not_found'; instances: string[] }
  | { ok: false; kind: 'instance_too_large'; bytes: number; instance: string }
  /** The listing names the instance and the archive answered 404 for it. */
  | { ok: false; kind: 'instance_not_served'; cik: string; instance: string };

/**
 * The largest instance read, by its listed size: about twice the largest found in SEC's
 * archive, HSBC's 48 MB. It stops a listing gone wrong, not a real filing.
 */
export const MAX_INSTANCE_BYTES = 100_000_000;

/**
 * How long one call waits for its facts. A body that keeps arriving is never a failure, however
 * slow, so this is what keeps a call inside a client's 60-second default.
 */
export const FACTS_WAIT_MS = 45_000;

/** How long a read goes on once a call has stopped waiting, so that the next one finds it done. */
const LOAD_LIMIT_MS = 180_000;

/** How long the labels may take. The facts are complete without them. */
const LABELS_LIMIT_MS = 10_000;

/** Most memory the facts kept may take, by {@link retainedBytes}. */
export const FACTS_CACHE_BYTES = 64 * 1_048_576;

/**
 * Heap one kept fact, context, and label take, at least the most measured under Bun or Node over
 * ten filings of 41 to 29,515 facts.
 */
const FACT_BYTES = 140;
const CONTEXT_BYTES = 340;
const LABEL_BYTES = 180;

type FactsRead = { ok: true; read: FilingFacts };

/** One read of a filing, which every call asking for it meanwhile waits on. */
interface FactsLoad {
  /** Stops the read. */
  controller: AbortController;
  /** Never rejects: with no call left waiting, nothing would take the error. */
  outcome: Promise<{ value: FactsRead | FactsMiss } | { error: unknown }>;
  /** Set once a call has given up waiting: the read then goes on for the call that retries. */
  outlives: boolean;
  scope: CallScope;
  waiting: number;
}

/** The filings last read, by the accession, `cik`, and `document` asked for. */
let cachedFacts = new LruMap<FilingFacts>(FACTS_CACHE_BYTES);
const loads = new Map<string, FactsLoad>();

/** Forget every filing read, so the next read of each goes to SEC. */
export function clearFactsCache(): void {
  cachedFacts = new LruMap(FACTS_CACHE_BYTES);
}

/**
 * Read the facts of one filing: those of the instance `document` names, else of its largest.
 * Calls asking for the same filing at once share a read, which stops when the last of them is
 * cancelled. One that has waited {@link FACTS_WAIT_MS} fails as `sec_unreachable` and leaves the
 * read running, so that its retry is answered.
 */
export async function readFilingFacts(
  api: EdgarApiService,
  scope: CallScope,
  accessionNumber: string,
  providedCik: string | undefined,
  document: string | undefined,
): Promise<FactsRead | FactsMiss> {
  scope.signal.throwIfAborted();
  const key = `${accessionNumber}:${providedCik?.padStart(10, '0') ?? ''}:${document ?? ''}`;
  const cached = cachedFacts.get(key);
  if (cached?.labels) return { ok: true, read: cached };

  let load = loads.get(key);
  if (load === undefined) {
    load = startLoad(key, (loadScope) =>
      cached
        ? readMissingLabels(api, loadScope, accessionNumber, cached)
        : readUncached(api, loadScope, accessionNumber, providedCik, document),
    );
    loads.set(key, load);
  }
  return await waitFor(load, key, scope, accessionNumber);
}

function startLoad(
  key: string,
  read: (scope: CallScope) => Promise<FactsRead | FactsMiss>,
): FactsLoad {
  const controller = new AbortController();
  const scope = new CallScope(controller.signal);
  const limit = setTimeout(
    () => controller.abort(new DOMException('The read ran out of time.', 'TimeoutError')),
    LOAD_LIMIT_MS,
  );
  const load: FactsLoad = {
    controller,
    outcome: read(scope)
      .then((value) => {
        if (value.ok) cachedFacts.set(key, value.read, retainedBytes(value.read));
        return { value };
      })
      .catch((error: unknown) => ({ error }))
      .finally(() => {
        clearTimeout(limit);
        if (loads.get(key) === load) loads.delete(key);
      }),
    outlives: false,
    scope,
    waiting: 0,
  };
  return load;
}

async function waitFor(
  load: FactsLoad,
  key: string,
  waiter: CallScope,
  accessionNumber: string,
): Promise<FactsRead | FactsMiss> {
  const spentBefore = load.scope.spentMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waitedOut = new Promise<{ error: unknown }>((resolve) => {
    timer = setTimeout(() => {
      load.outlives = true;
      resolve({ error: stillArriving(accessionNumber) });
    }, FACTS_WAIT_MS);
  });
  load.waiting++;
  try {
    const outcome = await untilAborted(Promise.race([load.outcome, waitedOut]), waiter.signal);
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  } finally {
    clearTimeout(timer);
    waiter.charge(load.scope.spentMs - spentBefore);
    load.waiting--;
    if (load.waiting === 0 && !load.outlives) {
      // A call that comes next must not join a read that is being stopped.
      if (loads.get(key) === load) loads.delete(key);
      load.controller.abort(waiter.signal.reason);
    }
  }
}

async function readMissingLabels(
  api: EdgarApiService,
  scope: CallScope,
  accessionNumber: string,
  known: FilingFacts,
): Promise<FactsRead> {
  const { cik, facts, instance, labelsFile } = known;
  const labels = await readLabels(api, scope, cik, accessionNumber, instance, labelsFile);
  return { ok: true, read: { ...known, labels: labels && labelsOf(facts, labels) } };
}

async function readUncached(
  api: EdgarApiService,
  scope: CallScope,
  accessionNumber: string,
  providedCik: string | undefined,
  document: string | undefined,
): Promise<FactsRead | FactsMiss> {
  const located = await locateFiling(api, scope, accessionNumber, providedCik);
  if (!located.ok) return located;
  const { cik, items, submissions } = located;
  const instances = xbrlInstances(items);
  const [largest] = instances;
  if (!largest) return { ok: false, kind: 'no_xbrl', cik };
  const names = instances.map(({ name }) => name);
  const wanted = document && documentNamed(document, accessionNumber, items, null);
  const picked = wanted ? instances.find(({ name }) => isInstanceOf(name, wanted)) : largest;
  if (!picked) return { ok: false, kind: 'instance_not_found', instances: names };
  const { bytes = 0, labels: labelsFile, name: instance } = picked;
  if (bytes > MAX_INSTANCE_BYTES) return { ok: false, kind: 'instance_too_large', bytes, instance };

  const [facts, submission, labels] = await Promise.all([
    readInstance(api, scope, cik, accessionNumber, instance),
    readFormAndDate(api, scope, cik, accessionNumber, submissions),
    readLabels(api, scope, cik, accessionNumber, instance, labelsFile),
  ]);
  if (!facts) return { ok: false, kind: 'instance_not_served', cik, instance };
  return {
    ok: true,
    read: {
      ...submission,
      cik,
      companyName: submissions.name || undefined,
      facts,
      instance,
      labels: labels && labelsOf(facts, labels),
      labelsFile,
      others: names.filter((name) => name !== instance),
    },
  };
}

/** Whether `wanted` is an instance's name, or that of the inline document SEC made it from. */
function isInstanceOf(instance: string, wanted: string): boolean {
  const name = wanted.toLowerCase();
  return [name, name.replace(/\.html?$/, '_htm.xml')].includes(instance.toLowerCase());
}

/** The instance's facts, parsed as its body arrives; `null` when the archive answers 404. */
async function readInstance(
  api: EdgarApiService,
  scope: CallScope,
  cik: string,
  accessionNumber: string,
  instance: string,
): Promise<XbrlFact[] | null> {
  const url = filingArchiveUrl(cik, accessionNumber, instance);
  let parser = new XbrlInstanceParser(scope.signal);
  let decoder = new TextDecoder();
  try {
    const body = await api.sec.tryStreamBytes(url, scope, () => {
      parser = new XbrlInstanceParser(scope.signal);
      decoder = new TextDecoder();
      return async (chunk) => {
        await parser.write(decoder.decode(chunk, { stream: true }));
        return false;
      };
    });
    if (body === null) return null;
    await parser.write(decoder.decode());
    return parser.finish();
  } catch (error) {
    if (!(error instanceof UnreadableXmlError)) throw error;
    throw serviceUnavailable(
      `SEC EDGAR answered, but what it sent for ${instance} is not a whole XBRL instance.`,
      {
        reason: 'sec_unreachable',
        retryable: true,
        url,
        recovery: {
          hint: 'Retry the same call in a minute. If it fails the same way again, read the filing as text with secedgar_get_filing.',
        },
      },
      { cause: error },
    );
  }
}

/**
 * The form and filing date, from the filer's feed when the filing is in its recent window, else
 * from the filing's own header, which costs a request.
 */
async function readFormAndDate(
  api: EdgarApiService,
  scope: CallScope,
  cik: string,
  accessionNumber: string,
  { filings: { recent } }: SubmissionsResponse,
): Promise<Pick<FilingFacts, 'filingDate' | 'form'>> {
  const row = recent.accessionNumber.indexOf(accessionNumber);
  if (row >= 0) {
    return { filingDate: recent.filingDate[row] || undefined, form: recent.form[row] || undefined };
  }
  const header = await api.tryGetSubmissionHeader(cik, accessionNumber, scope);
  return { filingDate: header?.filingDate, form: header?.form };
}

/**
 * The labels file's lookup, an empty one when the filing has none, or `undefined` when SEC
 * failed to serve it, which the log records.
 */
async function readLabels(
  api: EdgarApiService,
  scope: CallScope,
  cik: string,
  accessionNumber: string,
  instance: string,
  file: string | undefined,
): Promise<LabelLookup | undefined> {
  if (file === undefined) return () => undefined;
  const limit = new AbortController();
  const timer = setTimeout(
    () => limit.abort(new DOMException('The labels took too long.', 'TimeoutError')),
    LABELS_LIMIT_MS,
  );
  const side = new CallScope(AbortSignal.any([scope.signal, limit.signal]), {
    sideRead: true,
    singleAttempt: true,
  });
  try {
    const text = await api.getFilingDocument(cik, accessionNumber, file, side);
    return /\.json$/i.test(file)
      ? metaLinksLabels(text, instance)
      : await linkbaseLabels(text, side.signal);
  } catch (error) {
    if (scope.signal.aborted) throw error;
    logger.warning(
      'The labels of an XBRL instance could not be read.',
      withExtra(requestContextService.createRequestContext({ operation: 'readLabels' }), {
        accessionNumber,
        file,
        ...failureFields(error),
      }),
    );
    return;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The labels of the names these facts use, out of all the file gives. Axes and members that share
 * a printed label take their standard ones, since filers print one label for two members, some by
 * mistake (Prologis prints "Europe" for Other Americas), and a table grouped by it would add them up.
 */
function labelsOf(facts: readonly XbrlFact[], lookup: LabelLookup): ReadonlyMap<string, string> {
  const labels = new Map<string, string>();
  const sharing = new Map<string, Set<string>>();
  const add = (name: string, label: string | undefined) => {
    if (label !== undefined) labels.set(name, detached(label));
  };
  const seen = new Set<string>();
  for (const { context, tag, taxonomy } of facts) {
    const element = `${taxonomy}:${tag}`;
    if (!seen.has(element)) add(element, lookup(element));
    seen.add(element);
    for (const name of context.dimensions.flatMap(({ axis, member }) => [axis, member])) {
      if (seen.has(name)) continue;
      seen.add(name);
      const label = lookup(name);
      add(name, label);
      if (label !== undefined) sharing.set(label, (sharing.get(label) ?? new Set()).add(name));
    }
  }
  for (const names of sharing.values()) {
    if (names.size > 1) for (const name of names) add(name, lookup(name, 'standard'));
  }
  return labels;
}

function retainedBytes({ facts, labels }: FilingFacts): number {
  const contexts = new Set(facts.map(({ context }) => context));
  const characters = facts.reduce(
    (n, fact) => n + (fact.kind === 'text' ? fact.text.length : 0),
    0,
  );
  return (
    facts.length * FACT_BYTES +
    contexts.size * CONTEXT_BYTES +
    (labels?.size ?? 0) * LABEL_BYTES +
    characters * 2
  );
}

function stillArriving(accessionNumber: string) {
  const seconds = FACTS_WAIT_MS / 1000;
  return serviceUnavailable(
    `SEC EDGAR has not finished sending the XBRL data of filing ${accessionNumber} after ${seconds} s.`,
    {
      reason: 'sec_unreachable',
      retryable: true,
      recovery: {
        hint: 'Retry the same call in a minute. The read goes on meanwhile, and the retry picks up its result.',
      },
    },
  );
}
