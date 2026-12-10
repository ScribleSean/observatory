// Static price table. Edit by hand to update. A price that changes gets a dated entry in `changes` instead of
// an edit, so requests before the change keep their price (scripts/price-table.mjs).
const prices = {
  "source": "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json",
  "checkedOn": "2026-12-10",
  "models": {
    "claude-fable-5": {
      "input": 10,
      "cachedInput": 1,
      "cacheWrite": 12.5,
      "output": 50,
      "cacheWrite1h": 20
    },
    "claude-fable-5-1": {
      "input": 10,
      "cachedInput": 0.25,
      "cacheWrite": 12.5,
      "output": 50,
      "cacheWrite1h": 20
    },
    "claude-fable-5-2": {
      "input": 8,
      "cachedInput": 0.2,
      "cacheWrite": 10,
      "output": 40,
      "cacheWrite1h": 16,
      "fastMultiplier": 2
    },
    "claude-haiku-5-5": {
      "input": 0.1,
      "cachedInput": 0.01,
      "cacheWrite": 0.125,
      "output": 0.5,
      "cacheWrite1h": 0.2
    },
    "claude-opus-4-8": {
      "input": 5,
      "cachedInput": 0.5,
      "cacheWrite": 6.25,
      "output": 25,
      "cacheWrite1h": 10
    },
    "claude-opus-5": {
      "input": 5,
      "cachedInput": 0.5,
      "cacheWrite": 6.25,
      "output": 25,
      "cacheWrite1h": 10,
      "fastMultiplier": 2
    },
    "claude-opus-5-5": {
      "input": 4,
      "cachedInput": 0.2,
      "cacheWrite": 5,
      "output": 20,
      "cacheWrite1h": 8,
      "fastMultiplier": 2
    },
    "claude-sonnet-5": {
      "input": 2,
      "cachedInput": 0.2,
      "cacheWrite": 2.5,
      "output": 10,
      "cacheWrite1h": 4
    },
    "claude-sonnet-5-5": {
      "input": 2,
      "cachedInput": 0.1,
      "cacheWrite": 2.5,
      "output": 10,
      "cacheWrite1h": 4
    },
    "gpt-5.6": {
      "input": 4,
      "cachedInput": 0.4,
      "cacheWrite": 5,
      "output": 20,
      "fastMultiplier": 2,
      "changes": [{"from": "2026-12-10", "input": 5, "cachedInput": 0.5, "cacheWrite": 6.25, "output": 30}]
    },
    "gpt-5.6-cyber": {
      "input": 12.5,
      "cachedInput": 1.25,
      "cacheWrite": 15.625,
      "output": 75
    },
    "gpt-5.6-luna": {
      "input": 0.2,
      "cachedInput": 0.02,
      "cacheWrite": 0.25,
      "output": 1.2,
      "fastMultiplier": 2
    },
    "gpt-5.6-sol": {
      "input": 4,
      "cachedInput": 0.4,
      "cacheWrite": 5,
      "output": 20,
      "fastMultiplier": 2,
      "changes": [{"from": "2026-12-10", "input": 5, "cachedInput": 0.5, "cacheWrite": 6.25, "output": 30}]
    },
    "gpt-5.6-terra": {
      "input": 2,
      "cachedInput": 0.2,
      "cacheWrite": 2.5,
      "output": 12,
      "fastMultiplier": 2
    },
    "gpt-6-astra": {
      "input": 10,
      "cachedInput": 1,
      "cacheWrite": 12.5,
      "output": 50,
      "fastMultiplier": 2
    },
    "gpt-6-luna": {
      "input": 0.1,
      "cachedInput": 0.01,
      "cacheWrite": 0.125,
      "output": 0.5,
      "fastMultiplier": 2
    },
    "gpt-6-sol": {
      "input": 2,
      "cachedInput": 0.2,
      "cacheWrite": 2.5,
      "output": 10,
      "fastMultiplier": 2
    },
    "gpt-6.1-sol": {
      "input": 2,
      "cachedInput": 0.1,
      "cacheWrite": 2.5,
      "output": 10,
      "fastMultiplier": 2
    },
    "gpt-daybreak-blue-latest": {
      "input": 4,
      "cachedInput": 0.4,
      "cacheWrite": 5,
      "output": 20,
      "changes": [{"from": "2026-12-10", "input": 5, "cachedInput": 0.5, "cacheWrite": 6.25, "output": 30}]
    },
    "gpt-daybreak-red-latest": {
      "input": 12.5,
      "cachedInput": 1.25,
      "cacheWrite": 15.625,
      "output": 75
    }
  }
};

export default prices;
