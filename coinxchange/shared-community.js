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
    <div data-community-feed></div>`;
  guestFeed.after(panel);
  const form = panel.querySelector('form');
  const postBody = form.querySelector('textarea');
  const status = panel.querySelector('[data-community-status]');
  const feed = panel.querySelector('[data-community-feed]');
  let owner = null;
  let generation = 0;
  let busy = false;
  let selectedPost = null;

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
    panel.querySelectorAll('button, textarea').forEach(element => { element.disabled = value; });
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
    }
  });
}
