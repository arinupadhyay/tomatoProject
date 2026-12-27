import { SUPPORT_INTENT } from '../utils/supportIntent.js';

/**
 * The read-only tools a support answer is built from. Both ways of answering use them: the AI
 * provider asks for them by name, and without AI the keyword intent decides which ones run.
 *
 * No tool takes an argument. The order was fixed and its owner checked before any tool can run, so
 * neither a customer's message nor a misled model can point a tool at somebody else's order. All
 * tools read the same snapshot, so two answers can't contradict each other.
 */
const ORDER_TOOLS = [
  {
    name: 'get_order_status',
    description: "The order's current status. Call it for where or how far an order is.",
    statementIds: ['ORDER_STATUS'],
  },
  {
    name: 'get_eta',
    description: 'The estimated arrival time, or why there is none.',
    statementIds: ['ETA'],
  },
  {
    name: 'get_delay_reason',
    description:
      'Whether the order is late against its first estimate, by how much, and which step took longer than planned.',
    statementIds: ['DELIVERY_DELAY'],
  },
  {
    name: 'get_rider_location',
    description: "The rider's last position and its age, and what support can do about a rider.",
    statementIds: ['RIDER_LOCATION', 'RIDER_HELP'],
  },
  {
    name: 'get_payment',
    description: 'What is recorded about the payment and any refund.',
    statementIds: ['PAYMENT', 'REFUND'],
  },
  {
    name: 'get_cancellation',
    description: 'Whether the order was cancelled, by whom and why, and how to cancel it.',
    statementIds: ['CANCELLATION', 'CANCEL_HELP'],
  },
  {
    name: 'get_restaurant_status',
    description: 'Whether the restaurant has accepted the order, and when the food was ready.',
    statementIds: ['RESTAURANT_STATUS'],
  },
];
const ACCOUNT_TOOLS = [
  {
    name: 'list_recent_orders',
    description:
      'Asks the customer which order they mean. Call it for any question about an order, because none was chosen.',
    statementIds: ['CLARIFY_ORDER'],
  },
];
const GENERAL_TOOL = {
  name: 'get_support_options',
  description: 'What support can help with. Call it for a greeting, a general or an unclear question.',
  statementIds: ['CAPABILITIES', 'CLARIFY_QUESTION'],
};

/**
 * One question's tools. `call(name)` runs a tool, and `statements` holds only the sentences that
 * the tools called so far have returned: an answer can't use a fact that no tool looked up.
 */
export function createSupportTools({ statements: available, plans, hasOrder }) {
  const tools = [...(hasOrder ? ORDER_TOOLS : ACCOUNT_TOOLS), GENERAL_TOOL];
  const statements = {};
  const calledTools = [];

  /** Returns null for a tool that doesn't exist. */
  function call(name) {
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) return null;
    if (!calledTools.includes(name)) calledTools.push(name);
    const found = tool.statementIds.filter((id) => Object.hasOwn(available, id));
    for (const id of found) statements[id] = available[id];
    return {
      statements: found.map((id) => ({
        id,
        text: available[id],
        requiredFor: Object.values(SUPPORT_INTENT).filter((intent) => plans[intent].includes(id)),
      })),
    };
  }

  return {
    definitions: tools.map(({ name, description }) => ({ name, description })),
    call,
    /** Runs every tool that returns one of these statements. */
    callFor: (statementIds) =>
      tools
        .filter((tool) => tool.statementIds.some((id) => statementIds.includes(id)))
        .forEach((tool) => call(tool.name)),
    statements,
    calledTools,
  };
}
