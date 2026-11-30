# Privacy Policy

Effective November 29, 2026. This policy covers the Explain browser extension.

Explain has no servers of its own. It does not collect analytics, telemetry, or usage data, and it does not sell or share your data with anyone.

## What Explain sends, and where

Explain sends data only when you select text, right-click, and choose **Explain**. Each request goes directly from your browser to the one AI provider you picked in Explain's settings, and nowhere else:

| Provider | Address |
| --- | --- |
| Google Gemini | `generativelanguage.googleapis.com` |
| Claude (Anthropic) | `api.anthropic.com` |
| OpenAI | `api.openai.com` |
| Grok (xAI) | `api.x.ai` |
| OpenRouter | `openrouter.ai` |

A request contains:

- the text you selected (up to 12,000 characters);
- the nearby text from the paragraph, list item, heading, or table cell that contains the selection (up to 5,000 characters);
- the page title (up to 300 characters);
- the model and effort level you chose, if any;
- your API key for that provider, which authenticates the request.

Explain does not send the page address, the page's HTML, or anything from pages where you have not chosen **Explain**. A provider you have not picked receives nothing.

### Model lists

When you save a key, or press **Update list**, Explain asks that provider which models your key can use. That request carries your API key and nothing else.

### Update checks

Chrome Web Store and Firefox Add-ons installations update through the browser automatically. Explain does not contact GitHub or run its own update checks.

## What Explain stores

Explain keeps these in the browser's extension local storage (`chrome.storage.local`) on this device: the API keys you saved, the provider, model and effort level you chose, and each provider's model list. None of it is synced, and all of it is deleted when you remove Explain. Selections and explanations are shown on the page and discarded.

## Permissions

- `contextMenus`: add **Explain** to the right-click menu when text is selected.
- `activeTab` and `scripting`: show the Explain card on the current tab only after you choose **Explain** from that menu.
- `storage`: keep your keys and settings on this device.
- Access to `generativelanguage.googleapis.com`: send Explain requests to Google Gemini.
- Optional access to `api.anthropic.com`, `api.openai.com`, `api.x.ai`, and `openrouter.ai`: your browser asks for each one only when you save a key for that provider.

## The providers' terms

Each provider processes your requests under its own terms, using your API key and account. Review them before you use Explain with sensitive material.

- Google Gemini: on the free tier, submitted content may be used to improve Google's products; Google states that paid tier content is not used for this purpose. See the [Gemini API Additional Terms of Service](https://ai.google.dev/gemini-api/terms) and [Google's Privacy Policy](https://policies.google.com/privacy).
- Claude: see [Anthropic's Privacy Policy](https://www.anthropic.com/legal/privacy).
- OpenAI: see [OpenAI's policies](https://openai.com/policies/). Explain asks OpenAI not to keep the response for later retrieval.
- Grok: see [xAI's legal pages](https://x.ai/legal). Explain asks xAI not to keep the response for later retrieval.
- OpenRouter: passes your request on to the company that runs the model you chose. See [OpenRouter's Privacy Policy](https://openrouter.ai/privacy).

## Contact

Questions or concerns: open an issue at https://github.com/canmenzo/explain/issues.
