// Guest discussions stay on the device. Member actions use the authenticated Data API.
export function createSharedCommunity(client) {
  const social = document.getElementById('social');
  const guestForm = document.getElementById('publish').closest('.card');
  const guestFeed = document.getElementById('socialFeed');
  const guestHeading = guestFeed.previousElementSibling;
  const introduction = social.querySelector('.muted');
  const guestIntroduction = introduction.textContent;
  const panel = document.createElement('div');
  panel.hidden = true;
  panel.innerHTML = `
    <form class="card">
      <h3>Start a conversation</h3>
      <label class="tiny" for="sharedPostBody">Post text</label>
      <textarea class="field" id="sharedPostBody" rows="3" maxlength="2000" required></textarea>
      <button class="btn">Publish Post</button>
    </form>
    <h2>Latest Discussions</h2>
    <div class="actions"><button class="btn secondary" type="button" data-community-refresh>Refresh discussions</button></div>
    <p class="muted" aria-live="polite" data-community-status></p>
    <div data-community-feed></div>
    <section class="card" hidden data-community-review aria-label="Review reports"></section>`;
  guestFeed.after(panel);
  const form = panel.querySelector('form');
  const postBody = form.querySelector('textarea');
  const status = panel.querySelector('[data-community-status]');
  const feed = panel.querySelector('[data-community-feed]');
  const review = panel.querySelector('[data-community-review]');
  let owner = null;
  let generation = 0;
  let busy = false;
  let selectedPost = null;
  let reviewGeneration = 0;

  function node(tag, label, className) {
    const element = document.createElement(tag);
    if (label) element.textContent = label;
    if (className) element.className = className;
    return element;
  }

  function button(label, action) {
    const element = node('button', label, 'textbtn');
    element.type = 'button';
    element.addEventListener('click', action);
    return element;
  }

  async function request(query) {
    const { data, error } = await query;
    if (error) throw error;
    return data;
  }

  function setBusy(value) {
    busy = value;
    panel.querySelectorAll('button, textarea, select').forEach(element => { element.disabled = value; });
  }

  function addReport(parent, kind, id) {
    const report = node('form');
    report.hidden = true;
    const reason = node('select', '', 'field');
    reason.setAttribute('aria-label', kind === 'reply' ? 'Reason for reporting reply' : 'Reason for reporting post');
    for (const [value, label] of [['spam','Spam'], ['abuse','Harassment'], ['misleading','Misleading content'], ['other','Other']]) {
      const option = node('option', label);
      option.value = value;
      reason.append(option);
    }
    const submit = node('button', 'Send report', 'btn secondary');
    const toggle = button(kind === 'reply' ? 'Report reply' : 'Report post', () => {
      if (busy) return;
      report.hidden = !report.hidden;
      toggle.setAttribute('aria-expanded', String(!report.hidden));
      if (!report.hidden) reason.focus(); else toggle.focus();
    });
    toggle.setAttribute('aria-expanded', 'false');
    report.append(reason, submit);
    parent.append(toggle, report);
    report.addEventListener('submit', async event => {
      event.preventDefault();
      if (!owner || busy) return;
      const epoch = generation;
      setBusy(true);
      status.textContent = '';
      try {
        const saved = await request(client.rpc('community_submit_report', {p_kind:kind,p_target:id,p_reason:reason.value}));
        if (epoch !== generation) return;
        if (saved !== true) throw new Error('Report was not saved.');
        status.textContent = 'Report received for private review.';
        report.hidden = true;
        toggle.setAttribute('aria-expanded','false');
      } catch {
        if (epoch === generation) status.textContent = 'Report not saved. The item may be gone or the reporting limit reached.';
      } finally {
        if (epoch === generation) {
          setBusy(false);
          if (report.hidden) toggle.focus();
        }
      }
    });
  }

  async function loadReview(opened = false) {
    const epoch = generation;
    const ticket = ++reviewGeneration;
    try {
      const rows = await request(client.rpc('community_report_queue'));
      if (epoch !== generation || ticket !== reviewGeneration || !Array.isArray(rows)) return;
      review.replaceChildren(node('h3','Community reports'));
      review.hidden = false;
      if (!opened) {
        review.append(button('Open report queue', () => void loadReview(true)));
        return;
      }
      review.append(button('Close report queue', () => void loadReview(false)));
      if (!rows.length) review.append(node('p','No pending reports.'));
      for (const row of rows) {
        const card = node('article','','item');
        card.append(node('h4', row.target_kind === 'reply' ? 'Reported reply' : 'Reported post'),
          node('p','Reason: ' + row.reason),
          node('p',row.target_body ?? 'This item is no longer available.'));
        if (row.target_kind === 'reply' && row.post_body) {
          card.append(node('p','Parent discussion: ' + row.post_body));
        }
        for (const [action,label] of [['keep','Dismiss report'], ['remove',row.target_kind === 'reply' ? 'Remove reported reply' : 'Remove post and its replies']]) {
          if (action === 'keep' && row.target_body === null) continue;
          card.append(button(row.target_body === null ? 'Resolve as already gone' : label, async () => {
            if (busy || !owner || epoch !== generation) return;
            if (action === 'remove' && row.target_body !== null && !window.confirm(label + '?')) return;
            setBusy(true);
            try {
              await request(client.rpc('community_resolve_report',{p_report:row.id,p_action:action}));
              if (epoch !== generation) return;
              await loadReview(true);
              if (epoch === generation) {
                status.textContent = 'Report resolved.';
                await refresh();
              }
            } catch {
              if (epoch === generation) status.textContent = 'Could not finish updating the report view. Refresh and check before retrying.';
            } finally { if (epoch === generation) setBusy(false); }
          }));
        }
        review.append(card);
      }
    } catch {
      if (epoch === generation && ticket === reviewGeneration) {
        review.hidden = true;
        review.replaceChildren();
        if (opened) status.textContent = 'The report queue is unavailable.';
      }
    }
  }

  async function refresh() {
    const epoch = generation;
    const member = owner;
    const posts = await request(client.from('community_posts').select('id,author_id,body,created_at')
      .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(30));
    const opened = posts.find(post => post.id === selectedPost);
    const [replies, likes] = opened ? await Promise.all([
      request(client.from('community_replies').select('id,author_id,body,created_at')
        .eq('post_id', opened.id).order('created_at', { ascending: false }).order('id', { ascending: false }).limit(50)),
      request(client.from('community_likes').select('post_id', { count: 'exact', head: true }).eq('post_id', opened.id)
        .then(result => ({ ...result, data: result.count })))
    ]) : [[], 0];
    const myLike = opened && await request(client.from('community_likes').select('post_id')
      .eq('post_id', opened.id).eq('author_id', member).maybeSingle());
    if (epoch !== generation || member !== owner) return;
    feed.replaceChildren();
    if (!posts.length) feed.append(node('p', 'No shared discussions yet.', 'muted'));
    for (const post of posts) {
      const card = node('article', '', 'card feedpost');
      card.append(node('p', post.author_id === member ? 'You' : 'Community member', 'tiny'),
        node('p', post.body, 'postbody'));
      const actions = node('div', '', 'postactions');
      actions.append(button(post === opened ? 'Close replies' : 'View replies', () => {
        if (busy) return;
        selectedPost = post === opened ? null : post.id;
        void run();
      }));
      if (post.author_id === member) actions.append(button('Remove my post', () => {
        if (window.confirm('Remove this post and its replies?')) {
          void run(() => request(client.from('community_posts').delete().eq('id', post.id)));
        }
      }));
      if (post.author_id !== member) addReport(actions, 'post', post.id);
      card.append(actions);
      if (post === opened) {
        const like = button(myLike ? 'Unlike' : 'Like', () => void run(() => request(myLike
          ? client.from('community_likes').delete().eq('post_id', post.id).eq('author_id', member)
          : client.from('community_likes').insert({ post_id: post.id }))));
        like.setAttribute('aria-pressed', String(Boolean(myLike)));
        actions.append(like, node('span', `${likes} likes`, 'tiny'));
        const replyForm = node('form');
        const reply = node('textarea', '', 'field');
        reply.required = true;
        reply.maxLength = 1000;
        reply.setAttribute('aria-label', 'Reply text');
        const submit = node('button', 'Post reply', 'btn secondary');
        replyForm.append(reply, submit);
        replyForm.addEventListener('submit', event => {
          event.preventDefault();
          const body = reply.value.trim();
          if (!body) return;
          void run(() => request(client.from('community_replies').insert({ post_id: post.id, body })));
        });
        card.append(replyForm);
        for (const entry of replies) {
          const item = node('div', '', 'item');
          item.append(node('p', entry.body, 'postbody'));
          if (entry.author_id === member) item.append(button('Remove my reply', () => {
            if (window.confirm('Remove this reply?')) {
              void run(() => request(client.from('community_replies').delete().eq('id', entry.id)));
            }
          }));
          if (entry.author_id !== member) addReport(item, 'reply', entry.id);
          card.append(item);
        }
      }
      feed.append(card);
    }
  }

  async function run(write) {
    if (!owner || busy) return;
    const epoch = generation;
    setBusy(true);
    status.textContent = '';
    try {
      if (write) await write();
      if (epoch !== generation) return;
      try { await refresh(); }
      catch {
        if (epoch === generation) status.textContent = write
          ? 'Change saved. Refresh discussions to see it.'
          : 'Shared discussions could not be loaded. Try refreshing.';
      }
    } catch {
      if (epoch === generation) status.textContent = 'The change could not be saved. Please try again.';
    } finally {
      if (epoch === generation) setBusy(false);
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    const body = postBody.value.trim();
    if (!body) return;
    void run(async () => {
      const epoch = generation;
      await request(client.from('community_posts').insert({ body }));
      if (epoch === generation) postBody.value = '';
    });
  });
  panel.querySelector('[data-community-refresh]').addEventListener('click', () => void run());

  function clear() {
    generation += 1;
    owner = null;
    selectedPost = null;
    feed.replaceChildren();
    review.replaceChildren();
    review.hidden = true;
    form.reset();
    status.textContent = '';
    setBusy(false);
    panel.hidden = true;
    guestForm.hidden = false;
    guestFeed.hidden = false;
    guestHeading.hidden = false;
    introduction.textContent = guestIntroduction;
  }

  return Object.freeze({
    clear,
    load(member) {
      if (owner === member) return;
      clear();
      owner = member;
      guestForm.hidden = true;
      guestFeed.hidden = true;
      guestHeading.hidden = true;
      panel.hidden = false;
      introduction.textContent = 'Share a find or ask a question. Signed-in members can read your posts and replies.';
      void run();
      void loadReview();
    }
  });
}
