const key = process.env.STRIPE_SECRET_KEY;
const connected = process.env.STRIPE_CONNECTED_ACCOUNT;
if (!/^sk_test_\w+$/.test(key)) {
  console.error('Test API key missing or invalid.');
  process.exit(1);
}
async function request(path) {
  try {
    const response = await fetch('https://api.stripe.com/v1/' + path, {
      headers: { Authorization: 'Bearer ' + key },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (response.ok) return await response.json();
    console.log('Stripe HTTP ' + response.status);
  } catch {
    console.log('Stripe connection failed.');
  }
}
const balance = await request('balance');
if (balance?.livemode !== false) {
  console.error('Stripe test mode not verified.');
  process.exit(1);
}
console.log('Stripe API test mode verified.');
const platform = await request('account');
console.log('Platform BLIK active: ' + (platform ? platform.capabilities?.blik_payments === 'active' : 'unknown'));
if (!/^acct_\w+$/.test(connected)) {
  console.error('Connected account missing or invalid.');
  process.exit(2);
}
const account = await request('accounts/' + connected);
if (!account) process.exit(2);
console.log('Connected account in Poland: ' + (account.country === 'PL'));
console.log('Connected account charges enabled: ' + (account.charges_enabled === true));
console.log('Connected account card active: ' + (account.capabilities?.card_payments === 'active'));
console.log('Connected account BLIK active: ' + (account.capabilities?.blik_payments === 'active'));
if (!(account.country === 'PL' && account.charges_enabled === true && account.capabilities?.card_payments === 'active')) process.exitCode = 2;
