export const SUMMARY_ROLE_KEY = 'duckRole';
export const SUMMARY_ROLE = 'session-summary';
export const PAGE_SUMMARY_ID_KEY = 'duckSummaryNodeId';

function postUpdated(nodeId: string) {
  figma.ui.postMessage({ type: 'summary-updated', nodeId });
}

function postError(message: string) {
  figma.ui.postMessage({ type: 'summary-error', message });
  figma.notify(message);
}

async function loadStickyFonts(sticky: StickyNode): Promise<void> {
  const text = sticky.text;
  const len = text.characters.length;
  const fonts = len > 0 ? text.getRangeAllFontNames(0, len) : [];
  if (fonts.length > 0) {
    await Promise.all(fonts.map((font) => figma.loadFontAsync(font)));
    return;
  }
  const name = text.fontName;
  if (name === figma.mixed) {
    await figma.loadFontAsync({ family: 'Inter', style: 'Regular' });
    return;
  }
  await figma.loadFontAsync(name);
}

function isOnPage(node: BaseNode, page: PageNode): boolean {
  let current: BaseNode | null = node;
  while (current) {
    if (current.type === 'PAGE') return current === page;
    current = current.parent;
  }
  return false;
}

// Reuse a remembered or tagged sticky only when it still lives on this page.
// The page is passed in, never read from figma.currentPage: the id lookup
// below awaits, and a page switch in that gap would send the fallback search
// off to whatever page is now in view and adopt its summary.
async function findSummarySticky(page: PageNode): Promise<StickyNode | null> {
  const storedId = page.getPluginData(PAGE_SUMMARY_ID_KEY);
  if (storedId) {
    const node = await figma.getNodeByIdAsync(storedId);
    if (node && !node.removed && node.type === 'STICKY' && isOnPage(node, page)) {
      return node;
    }
  }
  const tagged = page.findAll((n) => {
    return n.type === 'STICKY' && n.getPluginData(SUMMARY_ROLE_KEY) === SUMMARY_ROLE;
  });
  for (const n of tagged) {
    if (isOnPage(n, page)) return n as StickyNode;
  }
  return null;
}

// The page is passed in rather than read here: by the time this runs the
// user may have switched pages, and the id belongs to the page the sticky
// is actually on.
function tagSummary(sticky: StickyNode, page: PageNode) {
  sticky.setPluginData(SUMMARY_ROLE_KEY, SUMMARY_ROLE);
  sticky.name = 'Session Summary';
  page.setPluginData(PAGE_SUMMARY_ID_KEY, sticky.id);
}

// Runs are chained, never concurrent. Two quick clicks on Update summary
// used to start two runs, both of which awaited the node lookup, both of
// which found nothing, and both of which created a sticky: one ends up
// orphaned on the board with the page's stored id pointing at the other.
let queue: Promise<void> = Promise.resolve();

export function updateSummary(raw: string): Promise<void> {
  const page = figma.currentPage;
  const at = { ...figma.viewport.center };
  const update = () => runUpdate(raw, page, at);
  queue = queue.then(update, update);
  return queue;
}

// One living sticky on the current page. Create if missing, otherwise write
// in place. The node is left on the board when the session ends; the Worker
// chat is what expires.
async function runUpdate(raw: string, startedOn: PageNode, at: Vector) {
  const text = typeof raw === 'string' ? raw : String(raw || '');
  let sticky: StickyNode | null = null;
  let created = false;
  try {
    sticky = await findSummarySticky(startedOn);
    if (!sticky) {
      sticky = figma.createSticky();
      created = true;
      // createSticky puts the node on whichever page is in view, and the
      // lookup above can await. Switched in that gap, the summary would land
      // on the other page while this one remembered it, and selecting it
      // here would throw.
      if (sticky.parent !== startedOn) startedOn.appendChild(sticky);
    }
  } catch {
    postError("Couldn't create a session summary sticky.");
    return;
  }

  try {
    await loadStickyFonts(sticky);
    // The font load yields, which is long enough for a collaborator's sticky
    // to sync in. Creating a second one on top of theirs helps nobody, so
    // drop ours and write into what arrived.
    if (created) {
      // Its own catch: a failed lookup here is not the font failure the
      // outer handler reports, and is fine to ignore. Worst case we keep
      // the sticky we already made.
      let arrived: StickyNode | null = null;
      try {
        arrived = await findSummarySticky(startedOn);
      } catch {
        arrived = null;
      }
      if (arrived && arrived !== sticky) {
        sticky.remove();
        sticky = arrived;
        created = false;
        await loadStickyFonts(sticky);
      }
    }
    sticky.text.characters = text;
  } catch {
    if (created) sticky.remove();
    postError("Couldn't write that sticky: the font wouldn't load.");
    return;
  }

  tagSummary(sticky, startedOn);
  if (created) {
    sticky.x = Math.round(at.x - sticky.width / 2);
    sticky.y = Math.round(at.y - sticky.height / 2);
  }
  startedOn.selection = [sticky];
  figma.notify(created ? 'Dropped the session summary on your board.' : 'Updated the session summary.');
  postUpdated(sticky.id);
}
