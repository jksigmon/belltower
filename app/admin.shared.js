
// admin.shared.js
import { supabase } from './admin.supabase.js?v=2';

/* ===============================
   SHARED CACHES
================================ */
const familyCache = {};
const busGroupCache = {};
const schoolConfigCache = {};
let ceuRenewalRequirementsCache = null;

/* ===============================
   PAGINATED FETCH
================================ */

const FETCH_ALL_BATCH_SIZE = 1000;

/**
 * Runs a select that may return more than PostgREST's 1000-row cap.
 *
 * An unranged select is silently truncated at 1000 rows — no error, no
 * warning, the tail of the ordering just disappears. Anything that reads a
 * whole school's students, families, or guardians must page through with
 * .range() instead.
 *
 * @param {() => object} builder - returns a *fresh* PostgREST query each call
 *                                 (queries aren't reusable once awaited)
 * @returns {Promise<{ data?: any[], error?: object }>}
 */
export async function fetchAllRows(builder) {
  const rows = [];
  let from = 0;
  while (true) {
    const { data, error } = await builder().range(from, from + FETCH_ALL_BATCH_SIZE - 1);
    if (error) return { error };
    rows.push(...(data ?? []));
    if ((data?.length ?? 0) < FETCH_ALL_BATCH_SIZE) break;
    from += FETCH_ALL_BATCH_SIZE;
  }
  return { data: rows };
}

/* ===============================
   SCHOOL CONFIG
================================ */

/**
 * Loads and caches per-school configuration (grades, feature flags, etc.).
 * Returns an object with:
 *   name: string                 — school display name
 *   grade_levels: string[]       — ordered grade list for this school
 *   terminal_grade: string       — last grade before graduation
 *   uses_homerooms: boolean
 *   require_mvr_for_drivers: boolean
 *   current_academic_year: string — the year schedule/roster views treat as current
 *   modules: { [module]: boolean } — enabled state per module key
 */
export async function loadSchoolConfig(schoolId) {
  if (schoolConfigCache[schoolId]) return schoolConfigCache[schoolId];

  const [schoolRes, modulesRes] = await Promise.all([
    supabase
      .from('schools')
      .select('name, grade_levels, terminal_grade, uses_homerooms, require_mvr_for_drivers, current_academic_year')
      .eq('id', schoolId)
      .single(),
    supabase
      .from('school_modules')
      .select('module, enabled')
      .eq('school_id', schoolId),
  ]);

  const modules = {};
  (modulesRes.data ?? []).forEach(m => { modules[m.module] = m.enabled; });

  schoolConfigCache[schoolId] = { ...(schoolRes.data ?? {}), modules };
  return schoolConfigCache[schoolId];
}

/** Drops a school's cached config so the next loadSchoolConfig() call refetches.
 *  Needed after writing a column loadSchoolConfig selects (e.g. current_academic_year)
 *  so the change is visible without a full page reload. */
export function invalidateSchoolConfigCache(schoolId) {
  delete schoolConfigCache[schoolId];
}

/* ===============================
   CEU RENEWAL REQUIREMENTS (Licensure)
================================ */

export const CEU_CATEGORY_LABELS = {
  literacy:                 'Literacy',
  content:                  'Content',
  digital_learning:         'Digital Learning',
  administration:           'Administration',
  professional_discipline:  'Professional Discipline',
  general_other:            'General / Other',
};
export const CEU_TOTAL_TARGET = 8;

/**
 * Loads the NC CEU renewal-credit category breakdown (staff_category +
 * grade_band -> { category: targetCEUs }), cached for the page's lifetime.
 * Not school-scoped -- this is NC state licensure law, not per-school config.
 */
export async function loadCeuRenewalRequirements() {
  if (ceuRenewalRequirementsCache) return ceuRenewalRequirementsCache;

  const { data, error } = await supabase
    .from('ceu_renewal_requirements')
    .select('staff_category, grade_band, category_targets');

  if (error) {
    console.error('Failed to load CEU renewal requirements', error);
    return [];
  }
  ceuRenewalRequirementsCache = data || [];
  return ceuRenewalRequirementsCache;
}

/**
 * Returns { category: targetCEUs } summing to CEU_TOTAL_TARGET for the given
 * license, or null when it doesn't carry the NC 8-credit/5-year renewal
 * requirement at all -- a non-CPL license (IPL, Residency, Emergency, Permit,
 * CTE_Provisional), a substitute license, or a teaching license with no grade
 * authorization set (NC's literacy requirement hinges on grade band).
 *
 * `requirements` is the array from loadCeuRenewalRequirements().
 */
export function ceuTargetProfile(lic, requirements) {
  if (!lic || lic.license_type !== 'CPL') return null;
  const row = requirements.find(r =>
    r.staff_category === lic.category &&
    (r.grade_band === null || r.grade_band === lic.renewal_group)
  );
  return row ? row.category_targets : null;
}

/**
 * The renewal group a license's grade span usually implies. K-12 returns null
 * on purpose: the group depends on what the teacher is assigned to, so someone
 * has to pick it.
 */
export function defaultRenewalGroup(gradeAuthorization) {
  return { 'K-6': 'K-5', '6-9': '6-12', '9-12': '6-12' }[gradeAuthorization] ?? null;
}

/**
 * Splits a list of CEU entries into verified and pending totals. Both CEU
 * progress views (Licensure panel, Staff Portal) use this so an entry only
 * reads as earned once an administrator has signed off on it.
 */
export function ceuTotals(entries) {
  const totals = { verified: 0, pending: 0 };
  entries.forEach(c => {
    totals[c.verified ? 'verified' : 'pending'] += Number(c.ceu_amount);
  });
  return totals;
}

function ceuAmountLabel({ verified, pending }, target) {
  const goal = target == null ? '' : ` / ${target}`;
  return pending > 0
    ? `${verified.toFixed(3)} verified + ${pending.toFixed(3)} pending${goal}`
    : `${verified.toFixed(3)}${goal}`;
}

/** Headline row: "<label>  1.200 verified + 0.400 pending / 8". */
export function ceuProgressTotalHtml(entries, label, target) {
  return `<div class="ceu-progress-total">${esc(label)} <span>${ceuAmountLabel(ceuTotals(entries), target)}</span></div>`;
}

/** One bar per category. Green or amber is verified, the pale segment is pending. */
export function ceuProgressRowsHtml(entries, profile) {
  return Object.entries(profile).map(([cat, target]) => {
    const totals     = ceuTotals(entries.filter(c => c.category === cat));
    const verifiedPct = Math.min(100, (totals.verified / target) * 100);
    const pendingPct  = Math.min(100 - verifiedPct, (totals.pending / target) * 100);
    const short       = totals.verified < target;
    return `
      <div class="ceu-progress-row">
        <div class="ceu-progress-row-head"><span>${esc(CEU_CATEGORY_LABELS[cat] ?? cat)}</span><span>${ceuAmountLabel(totals, target)}</span></div>
        <div class="ceu-progress-bar-track">
          <div class="ceu-progress-bar-fill ${short ? 'short' : ''}" style="width:${verifiedPct}%;"></div>
          <div class="ceu-progress-bar-fill pending" style="width:${pendingPct}%;"></div>
        </div>
      </div>`;
  }).join('');
}

/* ===============================
   FAMILY OPTIONS (Students, Guardians)
================================ */
export async function loadFamilyOptions(selectors = [], schoolId) {
  if (!familyCache[schoolId]) {
    const { data, error } = await supabase
      .from('families')
      .select('id, carline_tag_number, family_name')
      .eq('school_id', schoolId)
      .eq('active', true)
      .order('carline_tag_sort', { ascending: true, nullsFirst: false });

    if (error) {
      console.error('Failed to load family options', error);
      return;
    }

    familyCache[schoolId] = data || [];
  }

  selectors.forEach(selector => {
    const select = document.querySelector(selector);
    if (!select) return;

    select.innerHTML = '<option value="">Select family</option>';

    familyCache[schoolId].forEach(f => {
      const opt = document.createElement('option');
      opt.value = f.id;
      opt.textContent = f.carline_tag_number
        ? `${f.carline_tag_number} – ${f.family_name ?? '(no name)'}`
        : (f.family_name ?? '(no name)');
      select.appendChild(opt);
    });
  });
}

/* ===============================
   BUS GROUP OPTIONS (Students)
================================ */
export async function loadBusGroupOptions(selector, schoolId) {
  if (!busGroupCache[schoolId]) {
    const { data, error } = await supabase
      .from('bus_groups')
      .select('id, name')
      .eq('school_id', schoolId)
      .order('name');

    if (error) {
      console.error('Failed to load bus group options', error);
      return;
    }

    busGroupCache[schoolId] = data || [];
  }

  const select = document.querySelector(selector);
  if (!select) return;

  select.innerHTML = '<option value="">No bus</option>';

  busGroupCache[schoolId].forEach(bg => {
    const opt = document.createElement('option');
    opt.value = bg.id;
    opt.textContent = bg.name;
    select.appendChild(opt);
  });
}

/* ===============================
   CACHE INVALIDATION (IMPORTANT)
================================ */
export function invalidateFamilyCache(schoolId) {
  if (schoolId) delete familyCache[schoolId];
  else Object.keys(familyCache).forEach(k => delete familyCache[k]);
}

export function searchFamilies(schoolId, term) {
  const cache = familyCache[schoolId] ?? [];
  if (!term) return cache.slice(0, 8);
  const t = term.toLowerCase();
  return cache.filter(f =>
    (f.family_name ?? '').toLowerCase().includes(t) ||
    String(f.carline_tag_number ?? '').includes(t)
  ).slice(0, 8);
}

export function getFamilyById(schoolId, id) {
  return (familyCache[schoolId] ?? []).find(f => f.id === id) ?? null;
}

export function invalidateBusGroupCache(schoolId) {
  if (schoolId) delete busGroupCache[schoolId];
  else Object.keys(busGroupCache).forEach(k => delete busGroupCache[k]);
}

/* ===============================
   CARLINE TAG NUMBER POOL
================================ */

// Family numbers (families.carline_tag_number) and pickup tags
// (carpools.tag_number) are unique within their own tables but draw from one
// shared pool at dismissal: carline resolves pickup tags BEFORE family numbers,
// so a duplicate silently makes the family unreachable and calls someone else's
// children. DB triggers reject these outright (see
// 20260817000001_carpool_students_and_tag_collisions.sql); this is the
// pre-flight check so the admin gets a plain-language warning instead of a
// raw Postgres error.
//
// Pass ignoreFamilyId/ignoreCarpoolId when editing an existing record so it
// doesn't collide with itself. Returns a description of the conflict, or null.
export async function findTagConflict(schoolId, tag, { ignoreFamilyId, ignoreCarpoolId } = {}) {
  const trimmed = String(tag ?? '').trim();
  if (!schoolId || !trimmed) return null;

  let familyQuery = supabase
    .from('families')
    .select('id, family_name, active')
    .eq('school_id', schoolId)
    .eq('carline_tag_number', trimmed);
  if (ignoreFamilyId) familyQuery = familyQuery.neq('id', ignoreFamilyId);

  let carpoolQuery = supabase
    .from('carpools')
    .select('id, tag_number, label, active')
    .eq('school_id', schoolId)
    .eq('tag_number', trimmed);
  if (ignoreCarpoolId) carpoolQuery = carpoolQuery.neq('id', ignoreCarpoolId);

  const [familyRes, carpoolRes] = await Promise.all([familyQuery, carpoolQuery]);

  // A failed lookup must not read as "no conflict" — that would wave through
  // exactly the collision this exists to prevent. Let the caller proceed and
  // rely on the DB trigger, but say so.
  if (familyRes.error || carpoolRes.error) {
    console.error('Tag conflict check failed', familyRes.error || carpoolRes.error);
    return null;
  }

  const family = familyRes.data?.[0];
  if (family) {
    const name = family.family_name?.trim() || '(Unnamed family)';
    return {
      type: 'family',
      message: `Number ${trimmed} is already the family number for ${name}` +
               `${family.active ? '' : ' (inactive)'}.`,
    };
  }

  const carpool = carpoolRes.data?.[0];
  if (carpool) {
    const name = carpool.label?.trim() || `Pickup tag #${carpool.tag_number}`;
    return {
      type: 'carpool',
      message: `Number ${trimmed} is already in use by the pickup tag "${name}"` +
               `${carpool.active ? '' : ' (inactive)'}.`,
    };
  }

  return null;
}

/* ===============================
   SHARED UI UTILITIES
================================ */

export function esc(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function getAvatarColor(name) {
  const colors = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899', '#14b8a6'];
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = name.charCodeAt(i) + ((hash << 5) - hash);
  return colors[Math.abs(hash) % colors.length];
}

/**
 * Chip colors for resource-document categories, shared by the admin
 * Operations Manual and the staff Resources page so a category looks the
 * same on both.
 *
 * Categories store a *key* from this map rather than a raw hex value:
 * each entry is a hand-checked background/foreground pair, so any stored
 * value is guaranteed readable. Letting admins pick an arbitrary hex
 * would eventually produce yellow-on-white chips nobody can read.
 */
export const CATEGORY_COLORS = {
  blue:   { bg: '#dbeafe', fg: '#1e40af' },
  green:  { bg: '#d1fae5', fg: '#065f46' },
  violet: { bg: '#ede9fe', fg: '#5b21b6' },
  amber:  { bg: '#fef3c7', fg: '#92400e' },
  pink:   { bg: '#fce7f3', fg: '#9d174d' },
  cyan:   { bg: '#cffafe', fg: '#155e75' },
  rose:   { bg: '#ffe4e6', fg: '#9f1239' },
  slate:  { bg: '#f1f5f9', fg: '#334155' },
};

export const CATEGORY_COLOR_KEYS = Object.keys(CATEGORY_COLORS);

/**
 * Resolves a category's {bg, fg} chip colors. Falls back to a
 * deterministic pick seeded on `seed` (pass the category id) when no
 * color has been chosen, so an admin who never touches colors still
 * gets a varied, stable palette instead of everything looking the same.
 */
export function categoryChipStyle(colorKey, seed = '') {
  if (colorKey && CATEGORY_COLORS[colorKey]) return CATEGORY_COLORS[colorKey];
  let hash = 0;
  const s = String(seed);
  for (let i = 0; i < s.length; i++) hash = s.charCodeAt(i) + ((hash << 5) - hash);
  return CATEGORY_COLORS[CATEGORY_COLOR_KEYS[Math.abs(hash) % CATEGORY_COLOR_KEYS.length]];
}

export function debounce(fn, delay = 250) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), delay);
  };
}

export function cloneSelectOptions(sourceId, target, selectedValue) {
  target.innerHTML = '';
  document.querySelectorAll(`${sourceId} option`).forEach(opt =>
    target.appendChild(opt.cloneNode(true))
  );
  target.value = selectedValue ?? '';
}

/* ===============================
   GRADE UTILITIES
================================ */
export const GRADE_ORDER = ['PK', 'K', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'];

/**
 * Returns the next grade after `grade`, using the school's configured grade list.
 * Pass schoolConfig (from loadSchoolConfig) for per-school grades; omit for K-12 default.
 */
export function nextGrade(grade, schoolConfig) {
  const grades = schoolConfig?.grade_levels ?? GRADE_ORDER;
  const idx = grades.indexOf(grade);
  if (idx < 0 || idx >= grades.length - 1) return null;
  return grades[idx + 1];
}

/**
 * Returns true if `grade` is the last grade in this school's sequence.
 * Pass schoolConfig for per-school config; omit for K-12 default.
 */
export function isTerminalGrade(grade, schoolConfig) {
  if (schoolConfig?.terminal_grade) return grade === schoolConfig.terminal_grade;
  if (schoolConfig?.grade_levels?.length) return grade === schoolConfig.grade_levels[schoolConfig.grade_levels.length - 1];
  return grade === '12';
}

export function gradeLabel(grade) {
  if (!grade) return 'Unknown';
  if (grade === 'PK') return 'Pre-K';
  if (grade === 'K') return 'Kindergarten';
  const n = parseInt(grade);
  if (!isNaN(n)) {
    const v = n % 100;
    const suffix = (v >= 11 && v <= 13) ? 'th' : (['th', 'st', 'nd', 'rd'][v % 10] || 'th');
    return `${n}${suffix} Grade`;
  }
  return `Grade ${grade}`;
}

/* ===============================
   DATE / TIME UTILITIES
================================ */

/**
 * Formats a time string (HH:MM or HH:MM:SS) as "8:30 AM".
 * Returns empty string for falsy input.
 */
export function fmtTime(t) {
  if (!t) return '';
  const [h, m] = t.split(':');
  const hr = parseInt(h, 10);
  return `${hr % 12 || 12}:${m} ${hr >= 12 ? 'PM' : 'AM'}`;
}

/**
 * Returns today's date as an ISO date string (YYYY-MM-DD) in local time.
 */
export function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Formats a local Date object as YYYY-MM-DD using its local
 * year/month/day fields — unlike toISOString().slice(0,10), this does not
 * shift the date when the browser's timezone is UTC or ahead of UTC.
 */
export function toLocalISODate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Dashboard cards sit in a stretch-aligned grid, so one long list makes
 * every card in its row grow to match. This clamps any element marked
 * `data-clamp` to a fixed height and appends a "Show more" toggle to its
 * card when the content actually overflows.
 *
 * Call once after the dashboard's data has rendered (the elements must be
 * laid out — a clamped list inside a display:none card measures as 0 and
 * is skipped). Safe to re-run; it re-measures and drops stale toggles.
 *
 * @param {ParentNode} [root] scope to search; defaults to the document
 */
/**
 * How many upcoming birthdays a dashboard card shows before the rest go
 * behind its "View more birthdays" toggle. Shared so the staff and admin
 * cards stay in step. Anyone whose birthday is today or tomorrow is shown
 * regardless — see the callers.
 */
export const BDAY_VISIBLE = 4;

const _clampRoots = new Set();
let _clampResizeBound = false;

export function initDashClamps(root = document) {
  // Card width changes with the viewport, so what overflows changes too —
  // re-measure on resize (one listener, however many roots register).
  _clampRoots.add(root);
  if (!_clampResizeBound) {
    _clampResizeBound = true;
    window.addEventListener('resize', debounce(() => {
      _clampRoots.forEach(r => initDashClamps(r));
    }, 200));
  }

  root.querySelectorAll('[data-clamp]').forEach(el => {
    const card = el.closest('.dash-section');
    if (!card) return;

    const existing = card.querySelector('.dash-clamp-foot');
    const wasOpen  = el.classList.contains('dash-clamp-open');

    el.classList.add('dash-clamp');
    el.classList.toggle('dash-clamp-open', wasOpen);

    // scrollHeight only exceeds clientHeight while the clamp is applied
    const overflowing = wasOpen
      ? true
      : el.scrollHeight > el.clientHeight + 4;

    if (!overflowing) {
      el.classList.remove('dash-clamp', 'dash-clamp-open');
      existing?.remove();
      return;
    }
    if (existing) return;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dash-clamp-btn';
    const setLabel = open => {
      btn.innerHTML = `
        <span>${open ? 'Show less' : 'Show more'}</span>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="dash-clamp-icon"><polyline points="6 9 12 15 18 9"/></svg>`;
      btn.classList.toggle('dash-clamp-open', open);
    };
    setLabel(false);
    btn.addEventListener('click', () => {
      const open = !el.classList.contains('dash-clamp-open');
      el.classList.toggle('dash-clamp-open', open);
      setLabel(open);
    });

    const foot = document.createElement('div');
    foot.className = 'dash-card-foot dash-clamp-foot';
    foot.appendChild(btn);
    card.appendChild(foot);
  });
}

/**
 * Formats a date string or ISO timestamp as "May 22, 2026".
 * Handles date-only strings safely (avoids UTC-midnight timezone shift).
 */
export function fmtShortDate(dateStr) {
  if (!dateStr) return '—';
  const d = new Date(dateStr.includes('T') ? dateStr : dateStr + 'T12:00:00');
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

/**
 * Human-friendly relative date for "recently updated" style lists:
 * "Today", "Yesterday", "3 days ago", then falls back to fmtShortDate
 * once it's a week out (past that, an exact date is more useful than a
 * growing day count).
 *
 * Compares calendar days in local time rather than elapsed hours, so
 * something saved at 11pm still reads "Yesterday" when viewed at 1am
 * instead of the technically-true but confusing "2 hours ago".
 */
export function fmtRelativeDate(dateStr) {
  if (!dateStr) return '—';
  const d = new Date(dateStr.includes('T') ? dateStr : dateStr + 'T12:00:00');
  if (isNaN(d)) return '—';

  const startOfDay = x => new Date(x.getFullYear(), x.getMonth(), x.getDate());
  const days = Math.round((startOfDay(new Date()) - startOfDay(d)) / 86400000);

  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return `${days} days ago`;
  return fmtShortDate(dateStr);
}

/**
 * True when `dateStr` falls on today's local calendar date — used to
 * flag freshly-changed rows (e.g. the blue dot on Recently Updated).
 */
export function isToday(dateStr) {
  if (!dateStr) return false;
  const d = new Date(dateStr.includes('T') ? dateStr : dateStr + 'T12:00:00');
  if (isNaN(d)) return false;
  const now = new Date();
  return d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate();
}

/* ===============================
   ERROR HANDLING
================================ */

/**
 * Logs a Supabase error to the console and shows a user-friendly alert.
 * Distinguishes duplicate-key (23505) and permission (42501) errors.
 */
export function dbError(error, context = 'Operation failed') {
  console.error(context, error);
  let msg;
  if (error?.code === '23505') {
    msg = `${context}: this record already exists.`;
  } else if (error?.code === '42501') {
    msg = `${context}: permission denied.`;
  } else {
    msg = `${context}${error?.message ? ': ' + error.message : '.'}`;
  }
  showToast(msg, 'error');
}

export function showToast(message, type = 'success', duration = 4500) {
  let container = document.getElementById('toast-container');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toast-container';
    document.body.appendChild(container);
  }

  const icons = { success: '✓', error: '✕', warn: '⚠', info: 'ℹ' };
  const toast = document.createElement('div');
  toast.className = `toast toast--${type}`;

  const icon = document.createElement('em');
  icon.className = 'toast-icon';
  icon.textContent = icons[type] ?? icons.info;

  const msg = document.createElement('span');
  msg.className = 'toast-message';
  msg.textContent = message;

  const closeBtn = document.createElement('button');
  closeBtn.className = 'toast-close';
  closeBtn.setAttribute('aria-label', 'Dismiss');
  closeBtn.textContent = '×';

  toast.appendChild(icon);
  toast.appendChild(msg);
  toast.appendChild(closeBtn);

  const dismiss = () => {
    toast.classList.add('toast--out');
    setTimeout(() => toast.remove(), 220);
  };

  closeBtn.addEventListener('click', dismiss);
  container.appendChild(toast);
  requestAnimationFrame(() => requestAnimationFrame(() => toast.classList.add('toast--in')));

  if (duration > 0) {
    const timer = setTimeout(dismiss, duration);
    closeBtn.addEventListener('click', () => clearTimeout(timer), { once: true });
  }
}

// Custom icon for Class Placement — a generic 4-tile grid icon reads as
// "app launcher", not "assigning students to classes", so this marks one
// cell as occupied instead. Lucide covers every other quick-action icon.
const QA_CLASS_PLACEMENT_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7.5" height="7.5" rx="1.8"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.8"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.8"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.8"/><circle cx="17.25" cy="17.25" r="1.6" fill="currentColor" stroke="none"/></svg>`;

export const QA_ICONS = { classPlacement: QA_CLASS_PLACEMENT_ICON };

// Gooey hover pill. Two blue blobs (fast + lagging) sit under a goo filter so
// they melt together while travelling. Each blob has a white copy of the
// buttons clipped to its exact rectangle, so labels turn white precisely where
// the blue is, even mid-slide. Everything lives in the scrolling row, so
// offsetLeft stays aligned while the row is scrolled.
const QA_PAD_X = 14, QA_PAD_TOP = 5, QA_PAD_BOTTOM = 24, QA_BTN_H = 44;

function ensureQuickActionGooFilter() {
  if (document.getElementById('qaGooSvg')) return;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.id = 'qaGooSvg';
  svg.setAttribute('width', '0');
  svg.setAttribute('height', '0');
  svg.setAttribute('aria-hidden', 'true');
  svg.style.position = 'absolute';
  svg.innerHTML = `<defs><filter id="qa-goo" x="-5%" y="-40%" width="110%" height="180%" color-interpolation-filters="sRGB">
    <feGaussianBlur in="SourceGraphic" stdDeviation="7 0" result="b"/>
    <feColorMatrix in="b" mode="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 20 -10"/>
  </filter></defs>`;
  document.body.appendChild(svg);
}

function bindQuickActionPill(container, goo, glow, blobs, overlays) {
  const buttons = [...container.querySelectorAll('.qa-btn')];
  const last = buttons[buttons.length - 1];
  const contentW = () => last.offsetLeft + last.offsetWidth + QA_PAD_X;
  const sizeLayers = () => {
    const w = contentW() + 'px';
    goo.style.width = w;
    overlays.forEach(o => { o.style.width = w; });
  };
  const rectFor = (btn) => ({ left: btn.offsetLeft, width: btn.offsetWidth });
  const apply = (blob, overlay, r) => {
    blob.style.width = r.width + 'px';
    blob.style.transform = `translateX(${r.left}px)`;
    const right = contentW() - (r.left + r.width);
    overlay.style.clipPath =
      `inset(${QA_PAD_TOP}px ${right}px ${QA_PAD_BOTTOM}px ${r.left}px round ${QA_BTN_H / 2}px)`;
  };
  const layers = [goo, glow, ...overlays];

  const place = (btn) => {
    const first = !container.classList.contains('qa-active');
    sizeLayers();
    if (first) layers.concat(blobs).forEach(el => { el.style.transition = 'none'; });
    const r = rectFor(btn);
    blobs.forEach((blob, i) => apply(blob, overlays[i], r));
    glow.style.width = r.width + 'px';
    glow.style.transform = `translateX(${r.left}px)`;
    container.classList.add('qa-active');
    if (first) {
      void container.offsetWidth;
      layers.concat(blobs).forEach(el => { el.style.transition = ''; });
    }
  };
  const clear = () => container.classList.remove('qa-active');

  buttons.forEach(btn => {
    btn.addEventListener('mouseenter', () => place(btn));
    btn.addEventListener('focus', () => place(btn));
  });
  container.addEventListener('mouseleave', clear);
  container.addEventListener('focusout', (e) => {
    if (!container.contains(e.relatedTarget)) clear();
  });
}

/**
 * Renders the Quick Actions icon bar: icon + label pills. `actions` items
 * take { label, icon, href, external, iconSvg }, where `icon` is a lucide
 * name and `iconSvg` (optional) is raw SVG markup for a custom icon instead.
 */
export function renderQuickActions(container, actions) {
  if (!container || !actions.length) return;
  container.innerHTML = '';
  // Goo layer (two blobs) sits behind the buttons; see bindQuickActionPill.
  ensureQuickActionGooFilter();
  const goo = document.createElement('div');
  goo.className = 'qa-goo';
  goo.setAttribute('aria-hidden', 'true');
  const blobs = ['qa-blob qa-blob--lead', 'qa-blob qa-blob--trail'].map(cls => {
    const b = document.createElement('span');
    b.className = cls;
    goo.appendChild(b);
    return b;
  });
  container.appendChild(goo);
  // Glow is its own element (not part of the filtered goo) so it tracks the
  // fast blob instead of waiting for the lagging one to settle.
  const glow = document.createElement('span');
  glow.className = 'qa-glow';
  glow.setAttribute('aria-hidden', 'true');
  container.appendChild(glow);
  actions.forEach(({ label, icon, iconSvg, href, external }) => {
    const a = document.createElement('a');
    a.className = 'qa-btn';
    a.href = href;
    if (external) a.target = '_blank';

    const iconWrap = document.createElement('span');
    iconWrap.className = 'qa-icon';
    iconWrap.setAttribute('aria-hidden', 'true');
    if (iconSvg) {
      iconWrap.innerHTML = iconSvg;
    } else {
      const i = document.createElement('i');
      i.dataset.lucide = icon;
      iconWrap.appendChild(i);
    }
    a.appendChild(iconWrap);

    const labelEl = document.createElement('span');
    labelEl.className = 'qa-label';
    labelEl.textContent = label;
    a.appendChild(labelEl);

    container.appendChild(a);
  });
  if (window.lucide) lucide.createIcons({ el: container });
  // White copies of the buttons, one per blob, each clipped to its blob.
  const overlays = blobs.map((_, i) => {
    const ov = document.createElement('div');
    ov.className = i ? 'qa-overlay qa-overlay--trail' : 'qa-overlay';
    ov.setAttribute('aria-hidden', 'true');
    container.querySelectorAll('.qa-btn').forEach(btn => {
      const c = btn.cloneNode(true);
      c.removeAttribute('href');
      c.removeAttribute('target');
      c.tabIndex = -1;
      ov.appendChild(c);
    });
    container.appendChild(ov);
    return ov;
  });
  bindQuickActionPill(container, goo, glow, blobs, overlays);

  const updateFades = () => {
    const max = container.scrollWidth - container.clientWidth;
    container.classList.toggle('qa-fade-l', container.scrollLeft > 1);
    container.classList.toggle('qa-fade-r', container.scrollLeft < max - 1);
  };
  container.addEventListener('scroll', updateFades, { passive: true });
  if (window.ResizeObserver) new ResizeObserver(updateFades).observe(container);
  updateFades();

  // Scrollbar is hidden (see .dash-actions-row) so a plain vertical wheel
  // scroll is the only affordance most mouse users have — Chrome doesn't
  // auto-redirect it to the horizontal axis the way some browsers do.
  // Only hijack the event when scrolling is actually vertical-dominant, so
  // a genuine trackpad horizontal swipe still passes through natively.
  if (!container.dataset.wheelBound) {
    container.dataset.wheelBound = 'true';
    container.addEventListener('wheel', (e) => {
      if (container.scrollWidth <= container.clientWidth) return;
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      e.preventDefault();
      container.scrollLeft += e.deltaY;
    }, { passive: false });
  }
}

/**
 * Build and download a CSV. `header` is an array of column names, `rows` an
 * array of arrays. Cells containing quotes, commas, or newlines are quoted
 * and internal quotes doubled, per RFC 4180.
 */
export function downloadCSV(filename, header, rows) {
  const escCell = v => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = [header, ...rows].map(row => row.map(escCell).join(',')).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
}

// school_calendar_events event_types that mean "school isn't in session" for
// leave-request warning purposes. pd_day and early_release are excluded on
// purpose — staff normally still work those days, so warning on them would
// just be noise.
export const NO_SCHOOL_EVENT_TYPES = ['no_school', 'holiday', 'break'];

export async function loadNoSchoolDays(supabase, schoolId) {
  const { data } = await supabase
    .from('school_calendar_events')
    .select('id, title, event_date, end_date, event_type, notes')
    .eq('school_id', schoolId)
    .in('event_type', NO_SCHOOL_EVENT_TYPES)
    .order('event_date', { ascending: true });
  return data ?? [];
}

// Subset of noSchoolDays whose [event_date, end_date||event_date] overlaps
// [startISO, endISO] (both 'YYYY-MM-DD').
export function noSchoolDaysInRange(noSchoolDays, startISO, endISO) {
  return noSchoolDays.filter(d => {
    const end = d.end_date || d.event_date;
    return d.event_date <= endISO && end >= startISO;
  });
}

/* ===============================
   REQUEST ATTACHMENTS (private bucket, signed URLs)
================================ */

const REQUEST_ATTACHMENTS_BUCKET = 'request-attachments';
// Rows saved before the bucket was made private stored the full public URL
// rather than a bare path; strip that prefix so old and new rows both
// resolve to a storage path we can sign.
const REQUEST_ATTACHMENTS_PUBLIC_MARKER = `/object/public/${REQUEST_ATTACHMENTS_BUCKET}/`;

export function requestAttachmentPath(value) {
  if (!value) return null;
  const idx = value.indexOf(REQUEST_ATTACHMENTS_PUBLIC_MARKER);
  return idx === -1 ? value : decodeURIComponent(value.slice(idx + REQUEST_ATTACHMENTS_PUBLIC_MARKER.length));
}

// Resolves a stored request-attachment value (bare path, or a legacy public
// URL) to a short-lived signed URL. Returns '' if there's nothing to sign or
// signing fails, so callers can fall back to showing no link.
export async function getRequestAttachmentUrl(value, { expiresIn = 3600 } = {}) {
  const path = requestAttachmentPath(value);
  if (!path) return '';
  const { data, error } = await supabase.storage
    .from(REQUEST_ATTACHMENTS_BUCKET)
    .createSignedUrl(path, expiresIn);
  return error ? '' : (data?.signedUrl ?? '');
}

// Batch variant for CSV export, where one export can touch many
// file-attachment values at once -- one storage call instead of one per
// value. Returns a Map from the original stored value to its signed URL
// (values with nothing to sign, or that fail to sign, are simply absent).
export async function getRequestAttachmentUrls(values, { expiresIn = 3600 } = {}) {
  const result = new Map();
  const uniquePaths = [...new Set(values.map(requestAttachmentPath).filter(Boolean))];
  if (!uniquePaths.length) return result;

  const { data } = await supabase.storage
    .from(REQUEST_ATTACHMENTS_BUCKET)
    .createSignedUrls(uniquePaths, expiresIn);

  // Keyed off each result's own `path` rather than array position -- safer
  // than assuming createSignedUrls preserves input order.
  const pathToSignedUrl = new Map();
  (data ?? []).forEach(d => {
    if (!d.error && d.signedUrl && d.path) pathToSignedUrl.set(d.path, d.signedUrl);
  });

  values.forEach(v => {
    const path = requestAttachmentPath(v);
    if (path && pathToSignedUrl.has(path)) result.set(v, pathToSignedUrl.get(path));
  });
  return result;
}
