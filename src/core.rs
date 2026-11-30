use serde_json::{json, Value};
use std::slice;
use std::str;

const SELECTION_LIMIT: usize = 12_000;
const MODEL_LIMIT: usize = 100;
const TERM_CHARS: usize = 40;
const TERM_WORDS: usize = 3;
const TERM_RADIUS: usize = 200;
const EFFORTS: [&str; 7] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

#[derive(Clone, Copy, PartialEq)]
enum Provider {
    Gemini,
    Anthropic,
    OpenAi,
    Xai,
    OpenRouter,
}

impl Provider {
    fn parse(id: &str) -> Option<Self> {
        Some(match id {
            "gemini" => Self::Gemini,
            "anthropic" => Self::Anthropic,
            "openai" => Self::OpenAi,
            "xai" => Self::Xai,
            "openrouter" => Self::OpenRouter,
            _ => return None,
        })
    }

    fn name(self) -> &'static str {
        match self {
            Self::Gemini => "Google Gemini",
            Self::Anthropic => "Claude",
            Self::OpenAi => "OpenAI",
            Self::Xai => "Grok",
            Self::OpenRouter => "OpenRouter",
        }
    }
}

#[no_mangle]
pub extern "C" fn allocate(length: usize) -> *mut u8 {
    let mut buffer = vec![0; length].into_boxed_slice();
    let pointer = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    pointer
}

#[no_mangle]
pub unsafe extern "C" fn release(pointer: *mut u8, length: usize) {
    drop(Box::from_raw(slice::from_raw_parts_mut(pointer, length)));
}

unsafe fn input<'a>(pointer: *const u8, length: usize) -> Option<&'a str> {
    str::from_utf8(slice::from_raw_parts(pointer, length)).ok()
}

fn clipped(text: &str, limit: usize) -> &str {
    text.char_indices()
        .nth(limit)
        .map(|(index, _)| &text[..index])
        .unwrap_or(text)
}

fn valid_selection(text: &str) -> bool {
    !text.trim().is_empty() && text.chars().count() <= SELECTION_LIMIT
}

fn valid_model(model: &str) -> bool {
    !model.is_empty()
        && model.len() <= MODEL_LIMIT
        && model
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._:/-@".contains(c))
}

// A word or short phrase gets a quick definition instead of a full read of the passage.
fn is_term(text: &str) -> bool {
    let text = text.trim();
    !text.is_empty()
        && text.chars().count() <= TERM_CHARS
        && text.split_whitespace().count() <= TERM_WORDS
}

fn around<'a>(context: &'a str, term: &str) -> &'a str {
    let Some(index) = context.find(term) else {
        return clipped(context, TERM_RADIUS * 2);
    };
    let start = context[..index]
        .char_indices()
        .rev()
        .nth(TERM_RADIUS - 1)
        .map(|(start, _)| start)
        .unwrap_or(0);
    let after = index + term.len();
    &context[start..after + clipped(&context[after..], TERM_RADIUS).len()]
}

fn write(output: &mut [u8], value: &Value) -> usize {
    let Ok(bytes) = serde_json::to_vec(value) else {
        return 0;
    };
    if bytes.len() > output.len() {
        return 0;
    }
    output[..bytes.len()].copy_from_slice(&bytes);
    bytes.len()
}

#[no_mangle]
pub unsafe extern "C" fn selection_is_valid(pointer: *const u8, length: usize) -> u32 {
    input(pointer, length).map(valid_selection).unwrap_or(false) as u32
}

#[no_mangle]
pub unsafe extern "C" fn selection_is_term(pointer: *const u8, length: usize) -> u32 {
    input(pointer, length).map(is_term).unwrap_or(false) as u32
}

#[no_mangle]
pub extern "C" fn transition(state: u32, event: u32) -> u32 {
    match (state, event) {
        (0, 1) | (1, 1) => 1,
        (1, 2) => 2,
        (2, 3) => 3,
        (2, 4) => 4,
        (_, 5) => 0,
        (3 | 4, 1) => 1,
        (state, _) => state,
    }
}

// An empty effort leaves the provider's own default in place.
fn request_value(
    provider: Provider,
    model: &str,
    effort: &str,
    title: &str,
    context: &str,
    selection: &str,
) -> Result<Value, &'static str> {
    if !valid_model(model) {
        return Err("Choose a supported model.");
    }
    if !effort.is_empty() && !EFFORTS.contains(&effort) {
        return Err("Choose a supported effort level.");
    }
    let selection = clipped(selection, SELECTION_LIMIT);
    if !valid_selection(selection) {
        return Err("Select some text first.");
    }
    let prompt = if is_term(selection) {
        let term = selection.trim();
        format!(
            "You help a reader understand a word or short phrase on a web page. In plain language and one or two short sentences, say what it means. If it is slang, an idiom, an acronym, or jargon, say so. Use the nearby text only to pick the right sense; never guess at facts. Reply in plain text without Markdown.\n\nPage: {}\n\nNearby text:\n{}\n\nSelected text:\n{}",
            clipped(title, 300),
            around(context, term),
            term
        )
    } else {
        format!(
            "You help a reader understand a passage on a web page. In plain language and two or three short sentences, explain or summarize what the selected text means in its surrounding context. When it refers to someone or something specific, say who or what that is, but only if the context makes it clear. Spell out jargon, idioms, and figurative language. Stick to what the text supports; never guess at facts. Reply in plain text without Markdown.\n\nPage: {}\n\nNearby text:\n{}\n\nSelected text:\n{}",
            clipped(title, 300),
            clipped(context, 5000),
            selection
        )
    };
    // Every output cap below also has to hold the model's thinking.
    let mut body = match provider {
        Provider::Gemini => json!({
            "model": model,
            "contents": [{ "parts": [{ "text": prompt }] }],
            "generationConfig": { "temperature": 0.4, "maxOutputTokens": 8192 }
        }),
        Provider::Anthropic => json!({
            "model": model,
            "max_tokens": 16000,
            "stream": true,
            "messages": [{ "role": "user", "content": prompt }]
        }),
        // OpenAI and xAI keep responses for later retrieval unless told not to.
        Provider::OpenAi | Provider::Xai => {
            json!({ "model": model, "input": prompt, "stream": true, "store": false })
        }
        Provider::OpenRouter => json!({ "model": model, "input": prompt, "stream": true }),
    };
    if !effort.is_empty() {
        match provider {
            Provider::Gemini => {
                body["generationConfig"]["thinkingConfig"] = json!({ "thinkingLevel": effort })
            }
            Provider::Anthropic => body["output_config"] = json!({ "effort": effort }),
            _ => body["reasoning"] = json!({ "effort": effort }),
        }
    }
    Ok(body)
}

#[no_mangle]
pub unsafe extern "C" fn build_request(
    provider_pointer: *const u8,
    provider_length: usize,
    model_pointer: *const u8,
    model_length: usize,
    effort_pointer: *const u8,
    effort_length: usize,
    title_pointer: *const u8,
    title_length: usize,
    context_pointer: *const u8,
    context_length: usize,
    selection_pointer: *const u8,
    selection_length: usize,
    output_pointer: *mut u8,
    output_capacity: usize,
) -> usize {
    let output = slice::from_raw_parts_mut(output_pointer, output_capacity);
    let Some(provider) = input(provider_pointer, provider_length).and_then(Provider::parse) else {
        return write(output, &json!({ "error": "Choose a supported provider." }));
    };
    let (Some(model), Some(effort)) = (
        input(model_pointer, model_length),
        input(effort_pointer, effort_length),
    ) else {
        return write(output, &json!({ "error": "Choose a supported model." }));
    };
    let Some(title) = input(title_pointer, title_length) else {
        return write(output, &json!({ "error": "Invalid page title." }));
    };
    let Some(context) = input(context_pointer, context_length) else {
        return write(output, &json!({ "error": "Invalid nearby text." }));
    };
    let Some(selection) = input(selection_pointer, selection_length) else {
        return write(output, &json!({ "error": "Select some text first." }));
    };
    match request_value(provider, model, effort, title, context, selection) {
        Ok(value) => write(output, &value),
        Err(error) => write(output, &json!({ "error": error })),
    }
}

fn unreadable(provider: Provider) -> Value {
    json!({ "error": format!("{} returned an unreadable response.", provider.name()) })
}

fn declined(provider: Provider) -> Value {
    json!({ "error": format!("{} declined to explain this selection.", provider.name()) })
}

// Providers put the message at error.message, or make error itself the message.
fn error_message(parsed: &Value) -> Option<&str> {
    parsed["error"]["message"]
        .as_str()
        .or(parsed["error"].as_str())
        .or(parsed["response"]["error"]["message"].as_str())
}

// One server-sent event. Thinking and bookkeeping events carry no answer text.
fn chunk_value(provider: Provider, data: &str) -> Value {
    let Ok(parsed) = serde_json::from_str::<Value>(data) else {
        return unreadable(provider);
    };
    if let Some(message) = error_message(&parsed) {
        return json!({ "error": message });
    }
    let kind = parsed["type"].as_str().unwrap_or("");
    let text = match provider {
        Provider::Gemini => {
            if parsed["promptFeedback"]["blockReason"].is_string() {
                return declined(provider);
            }
            let answer: String = parsed["candidates"][0]["content"]["parts"]
                .as_array()
                .map(|parts| {
                    parts
                        .iter()
                        .filter(|part| part["thought"] != true)
                        .filter_map(|part| part["text"].as_str())
                        .collect()
                })
                .unwrap_or_default();
            return json!({ "text": answer });
        }
        Provider::Anthropic => {
            if parsed["delta"]["stop_reason"] == "refusal" {
                return declined(provider);
            }
            if kind == "content_block_delta" && parsed["delta"]["type"] == "text_delta" {
                parsed["delta"]["text"].as_str()
            } else {
                None
            }
        }
        _ => match kind {
            "response.output_text.delta" => parsed["delta"].as_str(),
            "error" | "response.failed" => {
                let message = parsed["message"].as_str().unwrap_or("");
                return json!({ "error": if message.is_empty() {
                    format!("{} could not finish the explanation.", provider.name())
                } else {
                    message.to_string()
                } });
            }
            _ => None,
        },
    };
    json!({ "text": text.unwrap_or("") })
}

// The body of a failed request.
fn failure_value(provider: Provider, status: u16, body: &str) -> Value {
    let parsed: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let name = provider.name();
    let message = error_message(&parsed).unwrap_or("");
    // Anthropic answers 401 to a valid key when the organization blocks browser requests.
    let rejected = !message.contains("CORS")
        && (status == 401 || (status == 403 && provider == Provider::Gemini));
    let error = if rejected {
        format!("{name} rejected this key. Check the key and try again.")
    } else if status == 429 {
        format!("{name} rate or usage limit reached. Try again later.")
    } else if message.is_empty() {
        format!("{name} returned {status}.")
    } else {
        message.to_string()
    };
    json!({ "error": error })
}

#[no_mangle]
pub unsafe extern "C" fn parse_response(
    status: u32,
    provider_pointer: *const u8,
    provider_length: usize,
    response_pointer: *const u8,
    response_length: usize,
    output_pointer: *mut u8,
    output_capacity: usize,
) -> usize {
    let output = slice::from_raw_parts_mut(output_pointer, output_capacity);
    let Some(provider) = input(provider_pointer, provider_length).and_then(Provider::parse) else {
        return write(output, &json!({ "error": "Choose a supported provider." }));
    };
    let body = input(response_pointer, response_length).unwrap_or("");
    write(
        output,
        &failure_value(provider, status.min(u16::MAX as u32) as u16, body),
    )
}

#[no_mangle]
pub unsafe extern "C" fn parse_chunk(
    provider_pointer: *const u8,
    provider_length: usize,
    data_pointer: *const u8,
    data_length: usize,
    output_pointer: *mut u8,
    output_capacity: usize,
) -> usize {
    let output = slice::from_raw_parts_mut(output_pointer, output_capacity);
    let Some(provider) = input(provider_pointer, provider_length).and_then(Provider::parse) else {
        return write(output, &json!({ "error": "Choose a supported provider." }));
    };
    let Some(data) = input(data_pointer, data_length) else {
        return write(output, &unreadable(provider));
    };
    write(output, &chunk_value(provider, data))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_unicode_selection_limits() {
        assert!(!valid_selection(" \n"));
        assert!(valid_selection("word"));
        assert!(valid_selection(&"猫".repeat(SELECTION_LIMIT)));
        assert!(!valid_selection(&"猫".repeat(SELECTION_LIMIT + 1)));
        assert_eq!(clipped("é猫x", 2), "é猫");
    }

    #[test]
    fn transitions_explanation_state() {
        assert_eq!(transition(0, 1), 1);
        assert_eq!(transition(1, 2), 2);
        assert_eq!(transition(2, 3), 3);
        assert_eq!(transition(2, 4), 4);
        assert_eq!(transition(4, 5), 0);
        assert_eq!(transition(0, 3), 0);
    }

    #[test]
    fn constructs_request_and_clips_unicode_without_breaking_text() {
        let payload = request_value(
            Provider::Gemini,
            "gemini-3.8-flash",
            "low",
            "page",
            &"猫".repeat(5002),
            "the selected \"quoted\" text here",
        )
        .unwrap();
        let prompt = payload["contents"][0]["parts"][0]["text"].as_str().unwrap();
        assert_eq!(prompt.matches('猫').count(), 5000);
        assert!(prompt.contains("the selected \"quoted\" text here"));
        assert_eq!(payload["generationConfig"]["maxOutputTokens"], 8192);
        assert_eq!(payload["generationConfig"]["thinkingConfig"]["thinkingLevel"], "low");
        let build = |model, effort, selection| request_value(Provider::Gemini, model, effort, "", "", selection);
        assert!(build("bad model", "", "word").is_err());
        assert!(build("", "", "word").is_err());
        assert!(build("gemini-3.8-flash", "extreme", "word").is_err());
        assert!(build("gemini-3.8-flash", "", " ").is_err());
    }

    #[test]
    fn short_terms_get_a_quick_request_with_nearby_text_only() {
        assert!(is_term(" THICC "));
        assert!(is_term("bank run"));
        assert!(!is_term("one two three four"));
        assert!(!is_term(&"a".repeat(TERM_CHARS + 1)));
        let context = format!("{}THICC{}", "猫".repeat(500), "x".repeat(500));
        assert_eq!(around(&context, "THICC").chars().count(), TERM_RADIUS * 2 + 5);
        assert_eq!(around("short THICC text", "THICC"), "short THICC text");
        let payload = request_value(Provider::Gemini, "gemini-3.6-flash", "minimal", "", &context, "THICC").unwrap();
        let prompt = payload["contents"][0]["parts"][0]["text"].as_str().unwrap();
        assert_eq!(prompt.matches('猫').count(), TERM_RADIUS);
        assert!(prompt.contains("word or short phrase"));
        assert_eq!(payload["generationConfig"]["thinkingConfig"]["thinkingLevel"], "minimal");
    }

    #[test]
    fn each_provider_gets_its_own_request_shape() {
        let build = |provider, model, effort| {
            request_value(provider, model, effort, "page", "nearby", "a selected passage of text").unwrap()
        };
        let gemini = build(Provider::Gemini, "gemini-4-neon", "");
        assert!(gemini["generationConfig"]["thinkingConfig"].is_null());
        let claude = build(Provider::Anthropic, "claude-opus-5-5", "xhigh");
        assert_eq!(claude["output_config"]["effort"], "xhigh");
        assert_eq!(claude["stream"], true);
        assert_eq!(claude["max_tokens"], 16000);
        assert!(claude["messages"][0]["content"].as_str().unwrap().contains("a selected passage of text"));
        assert!(claude["temperature"].is_null());
        assert!(build(Provider::Anthropic, "claude-haiku-4-5", "")["output_config"].is_null());
        let openai = build(Provider::OpenAi, "gpt-6-luna", "low");
        assert_eq!(openai["reasoning"]["effort"], "low");
        assert_eq!(openai["store"], false);
        assert!(openai["input"].as_str().unwrap().contains("nearby"));
        assert_eq!(build(Provider::Xai, "grok-4.3", "none")["reasoning"]["effort"], "none");
        let router = build(Provider::OpenRouter, "anthropic/claude-opus-5.5:free", "");
        assert!(router["reasoning"].is_null());
        assert!(router["store"].is_null());
        assert!(Provider::parse("other").is_none());
    }

    #[test]
    fn explains_failed_requests() {
        let error = |provider, status, body| failure_value(provider, status, body)["error"].as_str().unwrap().to_string();
        assert!(error(Provider::Gemini, 403, "{}").contains("Google Gemini rejected"));
        assert!(error(Provider::Anthropic, 401, r#"{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}"#).contains("Claude rejected"));
        assert!(error(Provider::Anthropic, 401, r#"{"error":{"message":"CORS requests are not allowed for this Organization"}}"#).starts_with("CORS"));
        assert_eq!(error(Provider::OpenRouter, 403, r#"{"error":{"code":403,"message":"Input flagged"}}"#), "Input flagged");
        assert!(error(Provider::OpenAi, 429, "{}").contains("OpenAI rate or usage limit"));
        assert_eq!(error(Provider::Gemini, 500, r#"{"error":{"message":"Service unavailable"}}"#), "Service unavailable");
        assert_eq!(error(Provider::Xai, 400, r#"{"code":"bad","error":"Unknown model"}"#), "Unknown model");
        assert_eq!(error(Provider::Xai, 502, "not json"), "Grok returned 502.");
    }

    #[test]
    fn parses_stream_chunks_without_thoughts() {
        let chunk = chunk_value;
        assert_eq!(
            chunk(Provider::Gemini, r#"{"candidates":[{"content":{"parts":[{"text":"plan","thought":true},{"text":" A word"}]}}]}"#)["text"],
            " A word"
        );
        assert_eq!(chunk(Provider::Gemini, r#"{"candidates":[{"finishReason":"STOP"}]}"#)["text"], "");
        assert!(chunk(Provider::Gemini, r#"{"promptFeedback":{"blockReason":"SAFETY"}}"#)["error"].is_string());
        assert!(chunk(Provider::Gemini, "not json")["error"].is_string());

        assert_eq!(chunk(Provider::Anthropic, r#"{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hello"}}"#)["text"], "Hello");
        assert_eq!(chunk(Provider::Anthropic, r#"{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hm"}}"#)["text"], "");
        assert_eq!(chunk(Provider::Anthropic, r#"{"type":"ping"}"#)["text"], "");
        assert_eq!(chunk(Provider::Anthropic, r#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#)["error"], "Overloaded");
        assert!(chunk(Provider::Anthropic, r#"{"type":"message_delta","delta":{"stop_reason":"refusal"}}"#)["error"].as_str().unwrap().contains("Claude declined"));
        assert_eq!(chunk(Provider::Anthropic, r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"}}"#)["text"], "");

        assert_eq!(chunk(Provider::OpenAi, r#"{"type":"response.output_text.delta","delta":"Hi"}"#)["text"], "Hi");
        assert_eq!(chunk(Provider::Xai, r#"{"type":"response.reasoning_text.delta","delta":"thinking"}"#)["text"], "");
        assert_eq!(chunk(Provider::OpenAi, r#"{"type":"error","message":"Rate limited"}"#)["error"], "Rate limited");
        assert_eq!(chunk(Provider::OpenRouter, r#"{"type":"response.failed","response":{"error":{"code":"server_error","message":"Provider down"}}}"#)["error"], "Provider down");
        assert!(chunk(Provider::OpenAi, r#"{"type":"response.failed","response":{}}"#)["error"].as_str().unwrap().contains("OpenAI could not finish"));
        assert_eq!(chunk(Provider::OpenRouter, r#"{"type":"response.completed","response":{"error":null}}"#)["text"], "");
    }
}
