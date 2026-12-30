const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseDeterministicFallback, validateToolCall } = require('../src/agent/intentResolver');
const Expense = require('../src/models/Expense');
const { normalizeMonth, queryExpensesSummary } = require('../src/agent/groundedQueries');
const { parseDateParam } = require('../src/agent/toolExecutor');

test('unrelated numbers are not interpreted as expense amounts', () => {
  const result = parseDeterministicFallback('I will save 5000 for a trip in 2026');

  assert.equal(result.toolName, 'general_answer');
});

test('expense questions with an unsupported year ask for a supported month', () => {
  const result = parseDeterministicFallback('How much did I spend in 2026?');

  assert.equal(result.toolName, 'request_clarification');
  assert.equal(result.params.missingField, 'month');
});

test('explicit expense requests preserve amount, category, and relative date', () => {
  const result = parseDeterministicFallback('Spent ₹1,250 on petrol yesterday');

  assert.equal(result.toolName, 'create_expense');
  assert.equal(result.params.amount, 1250);
  assert.equal(result.params.category, 'Travel & Commute');
  assert.equal(result.params.date, 'yesterday');
  assert.equal(result.params.isExplicitDate, true);
});

test('expense request without an amount asks for clarification', () => {
  const result = parseDeterministicFallback('I bought coffee');

  assert.equal(result.toolName, 'request_clarification');
  assert.equal(result.params.missingField, 'amount');
});

test('amount clarification replies retain the pending expense context', () => {
  const result = parseDeterministicFallback('₹400', [
    { role: 'user', content: 'Log an expense for petrol' },
    { role: 'assistant', content: 'What was the amount spent?' },
  ]);

  assert.equal(result.toolName, 'create_expense');
  assert.equal(result.params.amount, 400);
  assert.equal(result.params.category, 'Travel & Commute');
});

test('a duration is not treated as an expense amount', () => {
  const result = parseDeterministicFallback('I spent 2 hours at the station');

  assert.equal(result.toolName, 'request_clarification');
  assert.equal(result.params.missingField, 'amount');
});

test('logging tiffin without a meal type asks instead of assuming lunch', () => {
  const result = parseDeterministicFallback('Log tiffin');

  assert.equal(result.toolName, 'request_clarification');
  assert.equal(result.params.missingField, 'mealType');
});

test('tool validation rejects malformed financial actions', () => {
  assert.equal(validateToolCall('create_expense', { amount: Infinity }), false);
  assert.equal(validateToolCall('create_expense', { amount: 100, paymentMethod: 'Bitcoin' }), false);
  assert.equal(validateToolCall('update_expense', { targetQuery: 'last expense', updates: {} }), false);
  assert.equal(validateToolCall('log_tiffin', { mealType: 'snack' }), false);
  assert.equal(validateToolCall('query_expenses', { startDate: 'not-a-date' }), false);
  assert.equal(validateToolCall('query_expenses', {
    startDate: '2026-10-10',
    endDate: '2026-10-01',
  }), false);
});

test('natural month filters normalize to a concrete year-month', () => {
  const now = new Date(2027, 0, 15);

  assert.equal(normalizeMonth('this month', now), '2027-01');
  assert.equal(normalizeMonth('last month', now), '2026-12');
  assert.equal(normalizeMonth('2026-10', now), '2026-10');
  assert.equal(normalizeMonth('all', now), 'all');
  assert.throws(() => normalizeMonth('sometime last year', now), /Unsupported month value/);
});

test('grounded expense queries apply month and inclusive day boundaries', async () => {
  const originalFind = Expense.find;
  const queries = [];
  Expense.find = (query) => {
    queries.push(query);
    return {
      sort() {
        return this;
      },
      async limit() {
        return [];
      },
    };
  };

  try {
    await queryExpensesSummary({ userId: 'month-filter-test', month: 'this month' });
    await queryExpensesSummary({
      userId: 'day-filter-test',
      startDate: '2026-10-10',
      endDate: '2026-10-10',
    });

    const [monthQuery, dayQuery] = queries;
    assert.ok(monthQuery.date.$gte instanceof Date);
    assert.ok(monthQuery.date.$lt instanceof Date);
    assert.equal(monthQuery.date.$gte.getUTCDate(), 1);
    assert.equal(monthQuery.date.$gte.getUTCMonth(), new Date().getMonth());
    assert.equal(dayQuery.date.$gte.toISOString(), '2026-10-10T00:00:00.000Z');
    assert.equal(dayQuery.date.$lte.toISOString(), '2026-10-10T23:59:59.999Z');
  } finally {
    Expense.find = originalFind;
  }
});

test('deterministic queries preserve the requested month', () => {
  const lastMonth = parseDeterministicFallback('How much did I spend last month?');
  const namedMonth = parseDeterministicFallback('Show my food spending for October 2026');

  assert.equal(lastMonth.toolName, 'query_expenses');
  assert.equal(lastMonth.params.month, 'last month');
  assert.equal(namedMonth.toolName, 'query_expenses');
  assert.equal(namedMonth.params.month, '2026-10');
  assert.equal(namedMonth.params.category, 'Food & Dining');
});

test('deterministic queries use exact date bounds for relative-day requests', () => {
  const result = parseDeterministicFallback('How much did I spend yesterday?');
  const expected = new Date();
  expected.setDate(expected.getDate() - 1);
  const expectedDate = `${expected.getFullYear()}-${String(expected.getMonth() + 1).padStart(2, '0')}-${String(expected.getDate()).padStart(2, '0')}`;

  assert.equal(result.toolName, 'query_expenses');
  assert.equal(result.params.startDate, expectedDate);
  assert.equal(result.params.endDate, expectedDate);
});

test('relative dates are parsed and invalid dates are not silently changed to today', () => {
  const yesterday = parseDateParam('yesterday');
  const lastFriday = parseDateParam('last Friday');
  const tomorrow = parseDateParam('tomorrow');
  const expectedYesterday = new Date();
  expectedYesterday.setDate(expectedYesterday.getDate() - 1);
  const expectedTomorrow = new Date();
  expectedTomorrow.setDate(expectedTomorrow.getDate() + 1);

  assert.ok(yesterday instanceof Date);
  assert.equal(yesterday.toDateString(), expectedYesterday.toDateString());
  assert.equal(tomorrow.toDateString(), expectedTomorrow.toDateString());
  assert.equal(lastFriday.getDay(), 5);
  assert.equal(parseDateParam('a day that does not exist'), null);
  assert.equal(parseDateParam('2026-02-31'), null);
});
