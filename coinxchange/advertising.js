// Campaigns and billing are authorized by the server, never by browser metadata.
// Only aggregate, first-party ad events are recorded. No visitor identifier is stored.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REVIEW_STATES = new Set(['pending', 'approved', 'rejected']);
const BILLING_STATES = new Set(['not_started', 'incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due', 'canceled', 'unpaid', 'paused']);

function text(value, maximum) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maximum;
}

function httpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url : null;
  } catch { return null; }
}

function publicConfiguration(supabaseUrl, publicKey) {
  const url = httpsUrl(supabaseUrl);
  if (!url || url.pathname !== '/' || url.search || url.hash || typeof publicKey !== 'string') return null;
  const key = publicKey.trim();
  let publicCredential = /^sb_publishable_[A-Za-z0-9_-]{20,}$/.test(key);
  if (!publicCredential) {
    try {
      const encoded = key.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      publicCredential = JSON.parse(atob(encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '='))).role === 'anon';
    } catch { return null; }
  }
  return publicCredential ? { endpoint: url.origin + '/functions/v1/advertising-events', key } : null;
}

function validPublicCreative(campaign) {
  return campaign && UUID.test(campaign.id) && text(campaign.business_name, 80) &&
    text(campaign.headline, 100) && text(campaign.body, 240);
}

function validCreative(campaign) {
  return validPublicCreative(campaign) &&
    typeof campaign.destination_url === 'string' && campaign.destination_url.length <= 2048 &&
    Boolean(httpsUrl(campaign.destination_url));
}

function nullableDate(value) {
  return value === null || (typeof value === 'string' && Number.isFinite(Date.parse(value)));
}

function validDashboard(data) {
  const { campaign, billing, metrics } = data || {};
  if (campaign !== null && (!validCreative(campaign) || !REVIEW_STATES.has(campaign.review_status) ||
    typeof campaign.is_paused !== 'boolean' ||
    !Number.isSafeInteger(campaign.creative_revision) || campaign.creative_revision < 1 ||
    !(campaign.review_note === null || (typeof campaign.review_note === 'string' && campaign.review_note.length <= 1000)))) return false;
  if (!billing || !BILLING_STATES.has(billing.status) || typeof billing.cancel_at_period_end !== 'boolean' ||
    !nullableDate(billing.current_period_end) || !nullableDate(billing.paid_through)) return false;
  const count = value => Number.isSafeInteger(value) && value >= 0;
  if (!metrics || !count(metrics.impressions) || !count(metrics.clicks) || !Array.isArray(metrics.daily) || metrics.daily.length > 31) return false;
  const days = new Set();
  return metrics.daily.every(row => {
    if (!row || !/^\d{4}-\d{2}-\d{2}$/.test(row.day) || !Number.isFinite(Date.parse(row.day)) ||
      days.has(row.day) || !count(row.impressions) || !count(row.clicks)) return false;
    days.add(row.day);
    return true;
  });
}

function monthlyPrice(plan) {
  if (!plan || plan.enabled !== true || plan.interval !== 'month' ||
    !Number.isSafeInteger(plan.amount) || plan.amount <= 0 || !/^[a-z]{3}$/i.test(plan.currency) ||
    ![0, 2, 3].includes(plan.currencyExponent) || !text(plan.name, 120)) return null;
  try {
    const formatter = new Intl.NumberFormat(undefined, { style: 'currency', currency: plan.currency.toUpperCase() });
    return formatter.format(plan.amount / 10 ** plan.currencyExponent) + ' / month';
  } catch { return null; }
}

function formatDate(value) {
  return value ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(value)) + ' UTC' : '—';
}

function readableStatus(value) {
  return value.split('_').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}

function element(tag, content, className) {
  const node = document.createElement(tag);
  if (content !== undefined) node.textContent = content;
  if (className) node.className = className;
  return node;
}

function initializePublicPlacement(configuration) {
  const slot = document.getElementById('coinxchangeAdSlot');
  const creative = slot?.querySelector('[data-ad-creative]');
  if (!configuration || !creative) return;
  const request = async body => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(configuration.endpoint, {
        method: 'POST', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
        headers: { 'Content-Type': 'application/json', apikey: configuration.key },
        body: JSON.stringify(body), signal: controller.signal
      });
      if (!response.ok) throw new Error('Advertising unavailable.');
      return await response.json();
    } finally { clearTimeout(timer); }
  };
  void (async () => {
    try {
      const result = await request({ action: 'serve' });
      if (!validPublicCreative(result?.ad) || !text(result.impressionToken, 4096)) return;
      const clickUrl = httpsUrl(result.clickUrl);
      const endpoint = new URL(configuration.endpoint);
      if (!clickUrl || clickUrl.origin !== endpoint.origin || clickUrl.pathname !== endpoint.pathname ||
        !clickUrl.search || clickUrl.hash) return;

      const label = element('span', result.ad.recognition === 'premium' ? 'Sponsored · Premium' :
        result.ad.recognition === 'featured' ? 'Sponsored · Featured' : 'Sponsored', 'tiny');
      const business = element('p', result.ad.business_name, 'ad-business');
      const headline = element('a', result.ad.headline, 'ad-headline');
      headline.href = clickUrl.href;
      headline.target = '_blank';
      headline.rel = 'sponsored noopener noreferrer';
      headline.referrerPolicy = 'no-referrer';
      const body = element('p', result.ad.body);
      creative.replaceChildren(label, business, headline, body);
      creative.dataset.campaignId = result.ad.id;

      // A view counts only after half the creative is on screen for one continuous
      // second in a visible tab. The server also deduplicates the signed token.
      if (!('IntersectionObserver' in window)) return;
      let timer = null;
      let visible = false;
      let recorded = false;
      const stopTimer = () => { if (timer !== null) clearTimeout(timer); timer = null; };
      const schedule = () => {
        if (!visible || document.visibilityState !== 'visible' || recorded) { stopTimer(); return; }
        if (timer !== null) return;
        timer = setTimeout(() => {
          timer = null;
          if (!visible || document.visibilityState !== 'visible' || recorded) return;
          recorded = true;
          observer.disconnect();
          document.removeEventListener('visibilitychange', schedule);
          void request({ action: 'impression', token: result.impressionToken }).catch(() => {});
        }, 1000);
      };
      const observer = new IntersectionObserver(entries => {
        for (const entry of entries) if (entry.target === creative) visible = entry.isIntersecting && entry.intersectionRatio >= 0.5;
        schedule();
      }, { threshold: [0, 0.5, 1] });
      observer.observe(creative);
      document.addEventListener('visibilitychange', schedule);
    } catch { /* The neutral placement remains usable when no ad can be served. */ }
  })();
}

export function createAdvertising(client, { supabaseUrl, publicKey } = {}) {
  const configuration = publicConfiguration(supabaseUrl, publicKey);
  initializePublicPlacement(configuration);
  const member = document.getElementById('member');
  if (!member || !configuration || !client) return Object.freeze({ load: async () => {}, clear: () => {} });

  const styles = document.createElement('style');
  styles.textContent = `
    #advertiserDashboard,#advertisingReview{margin-top:24px;overflow-wrap:anywhere}
    #advertiserDashboard[hidden],#advertisingReview[hidden],#advertiserDashboard [hidden]{display:none!important}
    .ad-heading{margin:0 0 8px}.ad-intro{color:var(--muted);max-width:75ch;line-height:1.6}
    .ad-form{display:grid;gap:15px;margin:20px 0}.ad-form label{display:grid;gap:7px}
    .ad-form input,.ad-form textarea,.ad-review-note{width:100%;max-width:100%;box-sizing:border-box;background:var(--bg);color:var(--text);border:1px solid var(--line);border-radius:9px;padding:12px;font:inherit}
    .ad-form textarea,.ad-review-note{min-height:88px;resize:vertical}.ad-form small{color:var(--muted)}
    .ad-actions{display:flex;gap:12px;flex-wrap:wrap;margin:16px 0}.ad-actions button{min-height:44px;white-space:normal}
    .ad-status{min-height:1.5em;line-height:1.5}.ad-status[data-error="true"]{color:#ffc2b4}
    .ad-summary{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;margin:18px 0}
    .ad-summary>div,.ad-metric{padding:14px;border:1px solid var(--line);border-radius:10px;background:var(--panel2)}
    .ad-summary dt{color:var(--muted);font-size:.9rem}.ad-summary dd{margin:6px 0 0}.ad-plan{font-weight:700;color:var(--gold2)}
    .ad-metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin:18px 0}
    .ad-metric span{display:block;color:var(--muted);font-size:.85rem}.ad-metric strong{display:block;margin-top:7px;font-size:1.5rem}
    .ad-table-wrap{overflow:auto}.ad-table{width:100%;border-collapse:collapse;text-align:left}.ad-table caption{text-align:left;padding:10px 0;color:var(--muted)}
    .ad-table th,.ad-table td{padding:10px;border-bottom:1px solid var(--line)}.ad-table th:not(:first-child),.ad-table td:not(:first-child){text-align:right}
    .ad-review-card{margin-top:18px;padding:18px;border:1px solid var(--line);border-radius:12px}.ad-review-card h3{margin-top:0}
    .ad-review-card label{display:grid;gap:8px;margin-top:12px}.ad-review-card a{color:var(--gold2);overflow-wrap:anywhere}
    .ad-review-creative{padding:14px;background:var(--panel2);border-radius:8px;margin:12px 0}.ad-review-creative p{margin:6px 0}
    @media(max-width:540px){.ad-summary,.ad-metrics{grid-template-columns:1fr}.ad-actions button{flex:1 1 180px}.ad-table th,.ad-table td{padding:9px 6px}}
  `;
  document.head.append(styles);

  const panel = element('section', undefined, 'card');
  panel.id = 'advertiserDashboard';
  panel.hidden = true;
  panel.setAttribute('aria-labelledby', 'advertiserTitle');
  panel.innerHTML = `
    <h2 id="advertiserTitle" class="ad-heading" tabindex="-1">Advertise with MYCOINXCHANGE</h2>
    <p class="ad-intro">Reach collectors with a text advertisement. Submit your campaign for review, then start a monthly subscription after approval. Your first payment and approval are both required before your ad can appear.</p>
    <p class="ad-status" role="status" aria-live="polite" data-ad-status></p>
    <div data-ad-content hidden>
      <p class="ad-plan" data-ad-plan>Monthly subscriptions are not available yet.</p>
      <div data-ad-tiers hidden>
        <label for="adTier">Advertising tier</label>
        <select id="adTier" aria-describedby="adTierBenefits"></select>
        <p id="adTierBenefits" class="tiny"></p>
      </div>
      <form class="ad-form" id="advertiserCampaignForm">
        <label for="adBusinessName">Business name<input id="adBusinessName" name="business_name" maxlength="80" autocomplete="organization" required></label>
        <label for="adHeadline">Ad headline<input id="adHeadline" name="headline" maxlength="100" required></label>
        <label for="adBody">Ad description<textarea id="adBody" name="body" maxlength="240" required></textarea><small>Up to 240 characters. Advertisements display as plain text.</small></label>
        <label for="adDestination">Website address<input id="adDestination" name="destination_url" type="url" maxlength="2048" placeholder="https://your-business.example" required><small>Use an HTTPS website address.</small></label>
        <div><button class="btn gold" type="submit" data-ad-save>Submit for review</button></div>
      </form>
      <p class="tiny">Changing your ad sends it back for review and stops its display until it is approved again. Pausing or editing your ad does not cancel monthly billing.</p>
      <dl class="ad-summary">
        <div><dt>Campaign review</dt><dd data-ad-review>Not submitted</dd></div>
        <div><dt>Ad display</dt><dd data-ad-display>Not started</dd></div>
        <div><dt>Subscription</dt><dd data-ad-billing>Not started</dd></div>
        <div data-ad-current-tier-row hidden><dt>Current plan</dt><dd data-ad-current-tier></dd></div>
        <div><dt>Paid through</dt><dd data-ad-paid>—</dd></div>
      </dl>
      <p class="ad-intro" data-ad-review-note></p>
      <p class="ad-intro" data-ad-renewal></p>
      <div class="ad-actions">
        <button type="button" class="btn gold" data-ad-checkout disabled>Start monthly subscription</button>
        <button type="button" class="btn" data-ad-portal disabled>Manage billing / cancel</button>
        <button type="button" class="btn" data-ad-pause disabled>Pause ad</button>
      </div>
      <p class="tiny">Monthly subscriptions renew automatically until canceled. Manage billing to see invoices, update payment details, or cancel renewal. Cancellation takes effect according to the date shown in billing.</p>
      <h3>Campaign performance</h3>
      <p class="ad-intro">Last 30 days. Views count when at least half of your ad is visible for one continuous second. Clicks count visits through the ad link. These are aggregate events, not unique people or sales.</p>
      <div class="ad-metrics">
        <div class="ad-metric"><span>Ad views</span><strong data-ad-impressions>—</strong></div>
        <div class="ad-metric"><span>Ad clicks</span><strong data-ad-clicks>—</strong></div>
        <div class="ad-metric"><span>Click-through rate</span><strong data-ad-ctr>—</strong></div>
      </div>
      <div class="ad-table-wrap"><table class="ad-table"><caption>Daily ad activity · UTC</caption><thead><tr><th scope="col">Date</th><th scope="col">Views</th><th scope="col">Clicks</th></tr></thead><tbody data-ad-daily></tbody></table></div>
    </div>
    <div class="ad-actions"><button type="button" class="btn" data-ad-refresh>Refresh advertising</button></div>
  `;
  const reviewPanel = element('section', undefined, 'card');
  reviewPanel.id = 'advertisingReview';
  reviewPanel.hidden = true;
  reviewPanel.setAttribute('aria-labelledby', 'advertisingReviewTitle');
  reviewPanel.innerHTML = '<h2 id="advertisingReviewTitle">Advertising review</h2><p class="ad-intro">Review advertiser campaigns before they can start a subscription and appear. Editing a campaign requires another review.</p><p class="ad-status" role="status" aria-live="polite" data-ad-review-status></p><div data-ad-review-queue></div>';
  member.append(panel, reviewPanel);

  const find = selector => panel.querySelector(selector);
  const form = find('form');
  const status = find('[data-ad-status]');
  const content = find('[data-ad-content]');
  const checkout = find('[data-ad-checkout]');
  const tierGroup = find('[data-ad-tiers]');
  const tierChoice = find('#adTier');
  const tierBenefits = find('#adTierBenefits');
  const portal = find('[data-ad-portal]');
  const pause = find('[data-ad-pause]');
  const refresh = find('[data-ad-refresh]');
  const save = find('[data-ad-save]');
  const queue = reviewPanel.querySelector('[data-ad-review-queue]');
  const reviewStatus = reviewPanel.querySelector('[data-ad-review-status]');
  const fieldNames = ['business_name', 'headline', 'body', 'destination_url'];
  let generation = 0;
  let dashboard = null;
  let plan = null;
  let plans = [];
  let dirty = false;
  let busy = false;
  let active = false;

  function message(value, error = false) {
    status.textContent = value;
    status.dataset.error = String(error);
  }

  function selectedPlan() {
    return plans.length ? plans.find(item => item.tier === tierChoice.value) : plan;
  }

  function renderPlans() {
    tierGroup.hidden = plans.length === 0;
    if (plans.length) {
      const previous = tierChoice.value;
      const placeholder = element('option', 'Choose a tier');
      placeholder.value = '';
      tierChoice.replaceChildren(placeholder, ...plans.map(item => {
        const option = element('option', item.name + ' · ' + monthlyPrice(item));
        option.value = item.tier;
        return option;
      }));
      tierChoice.value = plans.some(item => item.tier === previous) ? previous : '';
    }
    renderPlan();
  }

  function renderPlan() {
    const selected = selectedPlan();
    const price = monthlyPrice(selected);
    find('[data-ad-plan]').textContent = price ? selected.name + ' · ' + price :
      plans.length ? 'Choose a monthly advertising tier.' : 'Monthly subscriptions are not available yet.';
    tierBenefits.textContent = selected?.tier ? selected.benefits : '';
  }

  function canCheckout() {
    return dashboard?.campaign?.review_status === 'approved' && Boolean(monthlyPrice(selectedPlan())) && !dirty &&
      ['not_started', 'canceled', 'incomplete_expired'].includes(dashboard.billing.status);
  }

  function controls() {
    form.querySelectorAll('input,textarea').forEach(node => { node.disabled = busy || !dashboard; });
    save.disabled = busy || !dashboard || (Boolean(dashboard.campaign) && !dirty);
    tierChoice.disabled = busy || !plans.length;
    checkout.disabled = busy || !active || !canCheckout();
    portal.disabled = busy || !dashboard || dashboard.billing.status === 'not_started';
    pause.disabled = busy || !dashboard?.campaign;
    refresh.disabled = busy;
    queue.querySelectorAll('button,textarea').forEach(node => { node.disabled = busy; });
  }

  function clear() {
    generation += 1;
    active = false;
    dashboard = null;
    plan = null;
    plans = [];
    tierChoice.replaceChildren();
    tierGroup.hidden = true;
    tierBenefits.textContent = '';
    dirty = false;
    busy = false;
    panel.hidden = true;
    reviewPanel.hidden = true;
    content.hidden = true;
    message('');
    form.reset();
    fieldNames.forEach(name => { form.elements.namedItem(name).value = ''; });
    find('[data-ad-plan]').textContent = 'Monthly subscriptions are not available yet.';
    ['review', 'display', 'billing', 'paid', 'impressions', 'clicks', 'ctr'].forEach(name => { find('[data-ad-' + name + ']').textContent = '—'; });
    find('[data-ad-review-note]').textContent = '';
    find('[data-ad-renewal]').textContent = '';
    find('[data-ad-daily]').replaceChildren();
    find('[data-ad-current-tier-row]').hidden = true;
    find('[data-ad-current-tier]').textContent = '';
    find('[data-ad-daily]').closest('table').hidden = true;
    queue.replaceChildren();
    reviewStatus.textContent = '';
    controls();
  }

  function renderDashboard() {
    const { campaign, billing, metrics } = dashboard;
    const tier = ['bronze', 'silver', 'gold'].includes(billing.tier) ? billing.tier : null;
    find('[data-ad-current-tier-row]').hidden = !tier;
    find('[data-ad-current-tier]').textContent = tier ? readableStatus(tier) : '';
    find('[data-ad-daily]').closest('table').hidden = tier === 'bronze';
    fieldNames.forEach(name => { form.elements.namedItem(name).value = campaign?.[name] || ''; });
    save.textContent = campaign ? 'Save and submit for review' : 'Submit for review';
    renderPlans();
    find('[data-ad-review]').textContent = campaign ? readableStatus(campaign.review_status) : 'Not submitted';
    find('[data-ad-review-note]').textContent = campaign?.review_note ? 'Review note: ' + campaign.review_note : '';
    find('[data-ad-billing]').textContent = readableStatus(billing.status);
    find('[data-ad-paid]').textContent = formatDate(billing.paid_through);
    find('[data-ad-display]').textContent = !campaign ? 'Not started' : campaign.is_paused ? 'Paused by you' :
      campaign.review_status !== 'approved' ? 'Awaiting approval' :
      (billing.status === 'active' && billing.paid_through && Date.parse(billing.paid_through) > Date.now()) ?
        'Eligible to appear' : 'Awaiting paid subscription';
    find('[data-ad-renewal]').textContent = billing.cancel_at_period_end
      ? 'Renewal is canceled. The current billing period ends ' + formatDate(billing.current_period_end) + '.'
      : billing.status === 'active' && billing.current_period_end
        ? 'Next billing period begins ' + formatDate(billing.current_period_end) + '. Manage billing to cancel renewal.'
        : 'Use Manage billing to confirm your subscription and payment details.';
    pause.textContent = campaign?.is_paused ? 'Resume ad' : 'Pause ad';
    find('[data-ad-impressions]').textContent = metrics.impressions.toLocaleString();
    find('[data-ad-clicks]').textContent = metrics.clicks.toLocaleString();
    find('[data-ad-ctr]').textContent = metrics.impressions ? (metrics.clicks / metrics.impressions * 100).toFixed(2) + '%' : '—';
    const rows = [...metrics.daily].sort((a, b) => b.day.localeCompare(a.day));
    const daily = find('[data-ad-daily]');
    daily.replaceChildren();
    for (const row of rows) {
      const tr = element('tr');
      tr.append(element('td', row.day), element('td', row.impressions.toLocaleString()), element('td', row.clicks.toLocaleString()));
      daily.append(tr);
    }
    if (!rows.length) {
      const cell = element('td', 'No recorded ad activity in the last 30 days.');
      cell.colSpan = 3;
      const row = element('tr');
      row.append(cell);
      daily.append(row);
    }
    content.hidden = false;
    if (!campaign) message('Create your campaign below. Payment becomes available after approval.');
    else if (campaign.review_status === 'pending') message('Your campaign is awaiting review. Checkout becomes available after approval.');
    else if (campaign.review_status === 'rejected') message('Your campaign needs changes before approval. Read the review note and submit an updated ad.');
    else message((plans.length || monthlyPrice(plan)) ? 'Your campaign is approved. Billing and performance below reflect the latest server update.' : 'Your campaign is approved. Monthly subscriptions are not available yet.');
    controls();
  }

  function renderReview(campaigns) {
    if (!Array.isArray(campaigns) || campaigns.some(campaign => !validCreative(campaign) ||
      !REVIEW_STATES.has(campaign.review_status) || !Number.isSafeInteger(campaign.creative_revision) || campaign.creative_revision < 1)) return;
    // Only a successful, protected RPC reveals this panel. User metadata is ignored.
    reviewPanel.hidden = false;
    reviewStatus.textContent = campaigns.length ? campaigns.length + ' campaign' + (campaigns.length === 1 ? '' : 's') + ' available for review.' : 'No campaigns are awaiting review.';
    for (const campaign of campaigns) {
      const card = element('article', undefined, 'ad-review-card');
      const title = element('h3', campaign.business_name);
      const review = element('p', 'Review: ' + readableStatus(campaign.review_status), 'tiny');
      const creative = element('div', undefined, 'ad-review-creative');
      creative.append(element('strong', campaign.headline), element('p', campaign.body));
      const destination = element('a', campaign.destination_url);
      destination.href = campaign.destination_url;
      destination.target = '_blank';
      destination.rel = 'noopener noreferrer';
      destination.referrerPolicy = 'no-referrer';
      const noteLabel = element('label', 'Review note');
      const note = element('textarea', undefined, 'ad-review-note');
      note.maxLength = 1000;
      note.setAttribute('aria-label', 'Review note for ' + campaign.business_name);
      noteLabel.append(note);
      const actions = element('div', undefined, 'ad-actions');
      for (const [decision, label] of [['approved', 'Approve campaign'], ['rejected', 'Request changes']]) {
        const button = element('button', label, 'btn');
        button.type = 'button';
        button.addEventListener('click', () => void mutate('review_ad_campaign', {
          p_campaign_id: campaign.id, p_decision: decision, p_review_note: note.value.trim(),
          p_expected_creative_revision: campaign.creative_revision
        }, 'The review could not be saved. Please refresh and try again.'));
        actions.append(button);
      }
      card.append(title, review, creative, destination, noteLabel, actions);
      queue.append(card);
    }
  }

  async function load() {
    clear();
    active = true;
    busy = true;
    const epoch = generation;
    panel.hidden = false;
    message('Loading your advertising account…');
    controls();
    const results = await Promise.allSettled([
      Promise.resolve().then(() => client.rpc('advertiser_dashboard')),
      Promise.resolve().then(() => client.functions.invoke('advertising-billing', { body: { action: 'plan' } })),
      Promise.resolve().then(() => client.rpc('ad_review_queue'))
    ]);
    if (epoch !== generation || !active) return;
    busy = false;
    const value = index => results[index].status === 'fulfilled' && !results[index].value?.error ? results[index].value?.data : null;
    const catalog = value(1);
    if (catalog?.enabled === true && Array.isArray(catalog.plans)) {
      const tiers = ['bronze', 'silver', 'gold'];
      if (catalog.plans.length === tiers.length && tiers.every(tier => catalog.plans.filter(item =>
        item?.tier === tier && monthlyPrice(item) && text(item.benefits, 240)).length === 1)) {
        plans = tiers.map(tier => catalog.plans.find(item => item.tier === tier));
      }
    } else plan = catalog;
    const data = value(0);
    if (validDashboard(data)) {
      dashboard = data;
      renderDashboard();
    } else message('Advertising account data is unavailable. Please refresh to try again.', true);
    renderReview(value(2));
    controls();
  }

  async function mutate(name, parameters, failureMessage) {
    if (!active || busy) return;
    busy = true;
    const epoch = generation;
    message('Saving…');
    controls();
    try {
      const result = await client.rpc(name, parameters);
      if (epoch !== generation || !active) return;
      if (result.error) throw result.error;
      await load();
    } catch (error) {
      if (epoch === generation && active) {
        if (name === 'review_ad_campaign' && error?.code === '40001') {
          const nextEpoch = generation + 1;
          await load();
          if (nextEpoch !== generation || !active) return;
          const changed = 'This campaign changed while you were reviewing it. The latest version is now shown. Review it again before approving.';
          message(changed, true);
          reviewStatus.textContent = changed;
          return;
        }
        message(failureMessage, true);
        if (name === 'review_ad_campaign') reviewStatus.textContent = failureMessage;
      }
    } finally {
      if (epoch === generation && active) { busy = false; controls(); }
    }
  }

  async function openBilling(action) {
    if (!active || busy || !dashboard || (action === 'checkout' ? !canCheckout() : dashboard.billing.status === 'not_started')) return;
    const epoch = generation;
    const tier = action === 'checkout' ? selectedPlan()?.tier : null;
    busy = true;
    message('Opening secure billing…');
    controls();
    try {
      const { data, error } = await client.functions.invoke('advertising-billing', { body: { action, ...(tier ? { tier } : {}) } });
      if (epoch !== generation || !active) return;
      if (error) throw error;
      const destination = httpsUrl(data?.url);
      const host = action === 'checkout' ? 'checkout.stripe.com' : 'billing.stripe.com';
      // Stripe Checkout uses the URL fragment to initialize its hosted session.
      if (!destination || destination.hostname !== host || destination.port ||
          (action === 'portal' && destination.hash)) throw new Error('Billing unavailable.');
      window.location.assign(destination.href);
    } catch {
      if (epoch === generation && active) message('Billing could not be opened. Please refresh and try again.', true);
    } finally {
      if (epoch === generation && active) { busy = false; controls(); }
    }
  }

  form.addEventListener('input', () => {
    if (!dashboard || busy) return;
    dirty = fieldNames.some(name => form.elements.namedItem(name).value !== (dashboard.campaign?.[name] || ''));
    if (dirty && dashboard.campaign) message('You have unsaved changes. Saving sends this ad back for review. Monthly billing continues unless you cancel it.');
    controls();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!active || busy || !dashboard || !form.reportValidity()) return;
    const values = Object.fromEntries(fieldNames.map(name => [name, form.elements.namedItem(name).value.trim()]));
    if (!text(values.business_name, 80) || !text(values.headline, 100) || !text(values.body, 240) ||
      values.destination_url.length > 2048 || !httpsUrl(values.destination_url)) {
      message('Complete every field and enter an HTTPS website address.', true);
      return;
    }
    void mutate('save_ad_campaign', Object.fromEntries(Object.entries(values).map(([name, value]) => ['p_' + name, value])), 'Your campaign could not be saved. Please refresh and try again.');
  });
  refresh.addEventListener('click', () => { if (active && !busy) void load(); });
  tierChoice.addEventListener('change', () => { renderPlan(); controls(); });
  checkout.addEventListener('click', () => void openBilling('checkout'));
  portal.addEventListener('click', () => void openBilling('portal'));
  pause.addEventListener('click', () => {
    if (dashboard?.campaign && !busy) void mutate('set_ad_paused', { p_paused: !dashboard.campaign.is_paused }, 'Your display preference could not be saved. Please try again.');
  });
  clear();
  return Object.freeze({ load, clear });
}
