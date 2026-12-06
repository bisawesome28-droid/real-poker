# End-to-end poker night through the real UI (mobile viewport), three independent browser contexts.
import re, sys, os
from playwright.sync_api import sync_playwright, expect

BASE = 'http://localhost:5173'
OUT = sys.argv[1] if len(sys.argv) > 1 else '/tmp/e2e'
os.makedirs(OUT, exist_ok=True)
step = [0]
def shot(page, name):
    step[0] += 1
    page.screenshot(path=f'{OUT}/{step[0]:02d}-{name}.png', full_page=True)

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    mk = lambda: browser.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True)
    ctx = {n: mk() for n in ['host', 'amy', 'ben']}
    pg = {n: c.new_page() for n, c in ctx.items()}
    errors = []
    for n, page in pg.items():
        page.on('pageerror', lambda e, n=n: errors.append(f'{n}: {e}'))
    expect.set_options(timeout=15000)

    def register(name):
        page = pg[name]
        page.goto(f'{BASE}/register')
        page.get_by_label('Username').fill(name + '_rp')
        page.get_by_label('Display name').fill(name.capitalize())
        page.get_by_label('Email').fill(f'{name}@example.com')
        page.get_by_label('Password').fill('correct-horse-9')
        page.get_by_role('button', name='Create account').click()
        expect(page.get_by_text('Welcome back')).to_be_visible()

    for n in pg: register(n)
    h, a, b = pg['host'], pg['amy'], pg['ben']
    shot(h, 'home-new-account')

    # League + permanent QR invitation
    h.goto(f'{BASE}/leagues/new')
    h.get_by_label('League name').fill('Thursday Night')
    h.get_by_role('radio', name='blue').click()
    h.get_by_role('button', name='Create league').click()
    expect(h.get_by_role('heading', name='Thursday Night')).to_be_visible()
    h.get_by_role('button', name='League QR code').click()
    league_link = h.get_by_test_id('invite-link').inner_text()
    shot(h, 'league-qr')
    h.keyboard.press('Escape')

    for page in (a, b):
        page.goto(league_link)
        page.get_by_role('button', name='Request to join').click()
        expect(page.get_by_text('Request sent')).to_be_visible()
    h.goto(league_link.replace('/invite/league/', '/leagues/').split('/leagues/')[0] + '/leagues')
    h.get_by_text('Thursday Night').first.click()
    h.get_by_role('link', name='Members').click()
    for _ in range(2):
        h.get_by_role('button', name='Approve').first.click()
        h.wait_for_timeout(600)
    expect(h.get_by_text('Members (3)')).to_be_visible()
    league_url = h.url.replace('/members', '')

    # Create + publish a league session (direct settlement)
    h.goto(league_url)
    h.get_by_role('link', name='New session').click()
    h.get_by_role('button', name='Continue').click()
    h.get_by_role('button', name='Publish').click()
    shot(h, 'publish-confirm')
    h.get_by_role('button', name=re.compile('Publish with Direct')).click()
    expect(h.get_by_text('Verification queue (0)')).to_be_visible()
    h.get_by_role('button', name='Session QR code').first.click()
    session_link = h.get_by_test_id('invite-link').inner_text()
    h.keyboard.press('Escape')

    for page in (a, b):
        page.goto(session_link)
        page.get_by_role('button', name='Join game').click()
        expect(page.get_by_text('Joined — awaiting initial buy-in')).to_be_visible()

    def submit(page, label, dollars, cents=None):
        page.get_by_role('button', name=label, exact=True).click()
        page.get_by_label('Whole dollars').fill(dollars)
        if cents: page.get_by_role('radio', name=cents).click()
        page.get_by_role('button', name=re.compile('^Submit')).click()
        expect(page.get_by_text(re.compile('^Submitted'))).to_be_visible()
        page.get_by_role('button', name='Done').click()

    def verify_all(n):
        h.reload()
        for _ in range(n):
            btn = h.get_by_role('button', name=re.compile(r'^Verify \$'))
            btn.first.click()
            h.wait_for_timeout(700)
        expect(h.get_by_role('button', name=re.compile(r'^Verify \$'))).to_have_count(0)

    submit(a, 'Buy in', '50'); submit(b, 'Buy in', '50')
    h.goto(h.url); shot(h, 'host-queue')
    verify_all(2)
    a.reload(); expect(a.get_by_text('Actively playing')).to_be_visible()
    shot(a, 'player-playing')
    submit(a, 'Rebuy', '20', '.50')
    verify_all(1)
    submit(a, 'Cash out', '100'); submit(b, 'Cash out', '20', '.75')
    a.reload(); shot(a, 'player-cashout-pending')
    verify_all(2)

    # Auto-closing -> reconciliation -> finalization ($0.25 discrepancy)
    h.reload()
    h.get_by_role('button', name='Review reconciliation').click()
    expect(h.get_by_text('Discrepancy of $0.25')).to_be_visible()
    shot(h, 'reconciliation')
    h.get_by_role('button', name='Finalize session').click()
    expect(h.get_by_text('permanently locks')).to_be_visible()
    h.get_by_role('button', name='Finalize', exact=True).click()
    expect(h.get_by_text(re.compile('permanently locked$'))).to_be_visible(); shot(h, 'host-finalized')

    a.reload(); expect(a.get_by_text('Your adjusted result')).to_be_visible(); shot(a, 'amy-final-result')
    amy_result = a.get_by_text(re.compile(r'^\+\$')).first.inner_text()

    # Two-party payment confirmation
    b.goto(f'{BASE}/payments'); b.get_by_text('To Amy').click()
    shot(b, 'ben-payment-detail')
    b.get_by_role('button', name=re.compile('^I paid')).click()
    expect(b.get_by_text('You marked this as sent')).to_be_visible()
    a.goto(f'{BASE}/home'); expect(a.get_by_text('Confirm a payment')).to_be_visible(); shot(a, 'amy-home-action')
    a.get_by_text('Confirm a payment').click()
    a.get_by_role('button', name='Payment received').click()
    expect(a.get_by_text('Confirmed received').first).to_be_visible()

    # Stats & league dashboard
    a.goto(f'{BASE}/account/stats'); expect(a.get_by_text('Net P&L')).to_be_visible(); shot(a, 'amy-stats')
    a.goto(league_url); expect(a.get_by_text('Your results here')).to_be_visible(); shot(a, 'amy-league-dashboard')
    h.set_viewport_size({'width': 1280, 'height': 860}); h.goto(f'{BASE}/home'); h.wait_for_timeout(800); shot(h, 'host-desktop-home')

    print('AMY RESULT', amy_result)
    print('PAGE ERRORS', errors)
    browser.close()
