'use strict';

// Studio admin panel: who may open a partner's dashboard (dafsync.com/partners/).
//
// A partner is the publisher of a maggid's shiurim (Mercaz Daf Yomi is the
// first). Their staff sign in with ordinary DafSync accounts; what makes an
// account a partner's is its address being on this list. An address can be
// added before its account exists: the dashboard opens from the first sign-in.
//
// The list is the partner_members table
// (supabase/migrations/20261130100000_partner_dashboard.sql), which only an
// admin can read or change -- that is the database's rule, not this panel's.
//
// Only wired up on studio/index.html, which ships #partnersList; a no-op
// everywhere else, like studio-profiles.js. Shares $/escapeHtml/showToast with
// the page's other classic scripts (app.js).

(function () {
  const PARTNERS = { mdy: 'Mercaz Daf Yomi' };
  const client = () => window.DafSyncAuth.client;
  const describe = (error) => {
    if (error?.code === '23505') return 'That address is already on the list.';
    if (error?.code === '23514') return 'That is not an email address.';
    if (error?.code === '42501') return 'Only an admin can change this list.';
    return error?.message || 'Something went wrong.';
  };

  function render(rows, accounts) {
    const list = $('partnersList');
    if (!rows.length) {
      list.innerHTML = '<p class="field-note">Nobody has partner access yet.</p>';
      return;
    }
    list.innerHTML = rows.map((row) => `
      <div class="note-item" data-email="${escapeHtml(row.email)}">
        <div class="note-item-head">
          <span class="note-item-author">${escapeHtml(row.email)}</span>
          <span class="note-item-time">${escapeHtml(PARTNERS[row.partner] || row.partner)}</span>
        </div>
        <div class="note-mod-actions">
          <span class="field-note">${accounts.has(row.email) ? 'Has a DafSync account' : 'No account yet: access begins when they sign up with this address'}</span>
          <button type="button" class="button ghost small partner-remove" data-email="${escapeHtml(row.email)}">Remove</button>
        </div>
      </div>`).join('');
    list.querySelectorAll('.partner-remove').forEach((button) => {
      button.addEventListener('click', () => remove(button.dataset.email));
    });
  }

  async function load() {
    const list = $('partnersList');
    list.innerHTML = '<p class="field-note">Loading…</p>';
    try {
      const { data, error } = await client().from('partner_members').select('email, partner, added_at').order('email', { ascending: true });
      if (error) throw error;
      const rows = data || [];
      // Which of the addresses already have an account (profiles_admin_read).
      let accounts = new Set();
      if (rows.length) {
        const found = await client().from('profiles').select('email').in('email', rows.map((row) => row.email));
        if (!found.error) accounts = new Set((found.data || []).map((row) => String(row.email).toLowerCase()));
      }
      render(rows, accounts);
    } catch (error) {
      list.innerHTML = `<p class="field-note">${escapeHtml(describe(error))}</p>`;
    }
  }

  async function add(event) {
    event.preventDefault();
    const input = $('partnerEmail');
    const email = input.value.trim().toLowerCase();
    if (!email) return;
    const { error } = await client().from('partner_members').insert({ email, partner: $('partnerChoice').value });
    if (error) { showToast(describe(error), 'error'); return; }
    input.value = '';
    showToast('Added.', 'normal');
    load();
  }

  async function remove(email) {
    const { error } = await client().from('partner_members').delete().eq('email', email);
    if (error) { showToast(describe(error), 'error'); return; }
    showToast('Removed.', 'normal');
    load();
  }

  function init() {
    if (!$('partnersList')) return; // not on studio -- nothing to attach to
    $('partnerForm').addEventListener('submit', add);
    // Admin status is not known when the page loads: wait for the sign-in to say.
    window.DafSyncAuth?.onChange((user, profile) => {
      if (user && profile?.is_admin) load();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
