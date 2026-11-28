const fs = require('fs');
const path = require('path');
const axios = require('axios');
const isOwnerOrSudo = require('../lib/isOwner');
const { extractAiAttachment, findAttachmentInMessage } = require('../lib/aiFileReader');

const CONFIG = path.join(process.cwd(), 'data', 'autoFeatures.json');
const AUTO_STATUS = path.join(process.cwd(), 'data', 'autoStatus.json');
const AUTO_READ = path.join(process.cwd(), 'data', 'autoread.json');

const defaults = {
  autoreact: false,
  autoseen: false,
  autoonline: true,
  autoreply: false,
  agentMode: false,
  systemPrompt: null
};

// Rolling per-chat history for AI context (capped for low RAM)
const MAX_CHAT_HISTORY = 18;
const MAX_TRACKED_CHATS = 200;
const chatHistoryMap = new Map();
const repliedMsgIds = new Map();
const botSentMsgIds = new Map();
const inFlightReplyChats = new Set();
const missingKeyNotifiedAt = new Map();
const pendingSystemPromptEdits = new Map();

const MISSING_KEY_COOLDOWN_MS = 10 * 60 * 1000;
const EDIT_SESSION_TTL_MS = 5 * 60 * 1000;

const SASUKE_TRIGGER_REGEX = /\b(sasukex?|saske|agent|bot)\b/i;

const DEFAULT_SYSTEM_PROMPT = `You are Agent Sasuke, a smart, helpful, and natural AI assistant on WhatsApp with live access to the ongoing chat history and uploaded files.
Match the user's language and vibe (English, Hindi, or Hinglish).
- For casual chat or quick questions, reply naturally in 1 to 2 short lines.
- For real tasks (coding, file/document analysis, summaries, explanations, troubleshooting, or writing), give a clear, accurate, complete answer without unnecessary filler.`;

function read() {
  try {
    return { ...defaults, ...JSON.parse(fs.readFileSync(CONFIG, 'utf8')) };
  } catch (_) {
    return { ...defaults };
  }
}

function save(data) {
  try {
    fs.writeFileSync(CONFIG, JSON.stringify(data, null, 2));
  } catch (err) {
    console.error('[autoFeatures] Error saving config:', err);
  }
}

function getActiveSystemPrompt(data = read()) {
  if (typeof data.systemPrompt === 'string' && data.systemPrompt.trim()) {
    return data.systemPrompt.trim();
  }
  return DEFAULT_SYSTEM_PROMPT;
}

function trackBotSentId(sentMsg) {
  const id = sentMsg?.key?.id;
  if (!id) return;
  botSentMsgIds.set(id, Date.now());
  if (botSentMsgIds.size > 500) {
    const oldest = botSentMsgIds.keys().next().value;
    botSentMsgIds.delete(oldest);
  }
}

async function sendTracked(sock, chatId, payload, options = {}) {
  const sent = await sock.sendMessage(chatId, payload, options);
  trackBotSentId(sent);
  return sent;
}

function isBotGeneratedMessage(message, text = '') {
  const msgId = message?.key?.id;
  if (msgId && botSentMsgIds.has(msgId)) return true;
  if (message?.key?.fromMe) {
    const t = String(text || '').trim();
    if (
      t.startsWith('╭━━━') ||
      t.startsWith('╭───') ||
      t.startsWith('⚠️ *AI is not configured yet.*') ||
      t.startsWith('✏️ *System Prompt Editor*') ||
      t.startsWith('✅ *System Prompt Updated!*') ||
      t.startsWith('❌ *System prompt edit cancelled') ||
      t.startsWith('♻️ *System prompt reset to default')
    ) {
      return true;
    }
  }
  return false;
}

function isSelfChat(sock, chatId) {
  const ownNum = (sock?.user?.id || '').split(':')[0].split('@')[0];
  const chatNum = String(chatId || '').split(':')[0].split('@')[0];
  return Boolean(ownNum && chatNum && ownNum === chatNum && String(chatId).endsWith('@s.whatsapp.net'));
}

// Sync companion files for seamless autoseen / autoread / autostatus
function syncAutoseen(enabled) {
  try {
    let statusCfg = { enabled: false, reactOn: false };
    if (fs.existsSync(AUTO_STATUS)) {
      try { statusCfg = JSON.parse(fs.readFileSync(AUTO_STATUS, 'utf8')); } catch (_) {}
    }
    statusCfg.enabled = enabled;
    fs.writeFileSync(AUTO_STATUS, JSON.stringify(statusCfg, null, 2));

    let readCfg = { enabled: false };
    if (fs.existsSync(AUTO_READ)) {
      try { readCfg = JSON.parse(fs.readFileSync(AUTO_READ, 'utf8')); } catch (_) {}
    }
    readCfg.enabled = enabled;
    fs.writeFileSync(AUTO_READ, JSON.stringify(readCfg, null, 2));
  } catch (err) {
    console.error('[autoFeatures] Error syncing autoseen config:', err);
  }
}

function getMissingAiEnvNotice() {
  return (
    '⚠️ *AI is not configured yet.*\n' +
    'Set `AI_API_KEY` (and optional `AI_BASE_URL`, default: `https://100milionseek.top/v1`) in your server Environment Variables / Hosting Panel Secrets, then restart the bot.'
  );
}

function getAiEndpointConfig() {
  let rawBase = (process.env.AI_BASE_URL || 'https://100milionseek.top/v1').trim();
  if (!/^https?:\/\//i.test(rawBase)) {
    rawBase = `https://${rawBase}`;
  }
  rawBase = rawBase.replace(/\/+$/, '');
  const url = rawBase.endsWith('/chat/completions') ? rawBase : `${rawBase}/chat/completions`;

  const apiKey = (process.env.AI_API_KEY || process.env.GROQ_API_KEY || '').trim();
  const primaryModel = (process.env.AI_MODEL || 'deepseek-v4.1-flash-free').trim();
  const fallbackModels = primaryModel === 'deepseek-v4.1-flash-free'
    ? ['deepseek-v4.1-flash-free', 'jev-1.13-free']
    : [primaryModel, 'deepseek-v4.1-flash-free'];

  return { url, baseUrl: rawBase, apiKey, models: fallbackModels };
}

async function toggle(sock, chatId, message, feature, value) {
  const sender = message.key.participant || message.key.remoteJid;
  const isOwner = message.key.fromMe || (await isOwnerOrSudo(sender, sock, chatId));
  if (!isOwner) {
    return sendTracked(sock, chatId, { text: '❌ *Permission Denied*\nOnly the bot owner or sudo can toggle this feature!' }, { quoted: message });
  }

  const data = read();
  const normalizedValue = String(value || '').toLowerCase().trim();

  if (!['on', 'off', 'status', 'enable', 'disable', '1', '0'].includes(normalizedValue) && normalizedValue !== '') {
    return sendTracked(sock, chatId, { text: `Usage: .${feature} on/off` }, { quoted: message });
  }

  const aiCfg = getAiEndpointConfig();
  const aiReady = Boolean(aiCfg.apiKey);

  if (normalizedValue === 'status' || normalizedValue === '') {
    const curState = data[feature] ? 'ON 🟢' : 'OFF 🔴';
    const aiLine = feature === 'autoreply'
      ? `\n┃ 🤖 *AI Key*       : [ ${aiReady ? 'Configured ✅' : 'Missing ⚠️'} ]`
      : '';
    const card = `╭━━━〔 ⚡ ꜱᴀꜱᴜᴋᴇ-𝐗 〕━━━╮
┃
┃ ⚙️ *FEATURE STATUS: ${feature.toUpperCase()}*
┃ 📡 *Current Mode* : [ ${curState} ]${aiLine}
┃
┣━━〔 💡 ᴄᴏᴍᴍᴀɴᴅꜱ 〕━━┫
┃ ✦ *.${feature} on*  ➔ Enable feature
┃ ✦ *.${feature} off* ➔ Disable feature
┃
╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯${feature === 'autoreply' && !aiReady ? `\n\n${getMissingAiEnvNotice()}` : ''}`;
    return sendTracked(sock, chatId, { text: card }, { quoted: message });
  }

  const turnOn = ['on', 'enable', '1'].includes(normalizedValue);
  data[feature] = turnOn;
  save(data);

  if (feature === 'autoreact') {
    try {
      const reactions = require('../lib/reactions');
      reactions.setAutoReactionEnabled(turnOn);
    } catch (_) {}
  } else if (feature === 'autoseen') {
    syncAutoseen(turnOn);
  }

  const footerNote = feature === 'autoseen'
    ? (turnOn ? '👁️ Auto-Seen active: incoming messages and WhatsApp statuses will be marked as seen automatically.' : '🛑 Auto-Seen disabled: messages and statuses will not be auto-viewed.')
    : feature === 'autoreply'
      ? (turnOn
        ? (aiReady
          ? '🤖 Agent Sasuke AI Auto-Reply is ON: incoming messages will receive context-aware AI replies.'
          : `🤖 Auto-Reply mode is ON, but AI cannot reply yet.\n\n${getMissingAiEnvNotice()}`)
        : '🛑 Auto-Reply all-messages paused (mentioning sasuke/saske/agent/bot or using .ai/.bot still triggers AI).')
      : (turnOn ? `✅ *${feature}* is now turned ON.` : `🛑 *${feature}* is now turned OFF.`);

  const card = `╭━━━〔 ⚡ ꜱᴀꜱᴜᴋᴇ-𝐗 〕━━━╮
┃
┃ ${turnOn ? '🟢' : '🔴'} *${feature.toUpperCase()}*
┃
┣━━〔 📋 ᴅᴇᴛᴀɪʟꜱ 〕━━┫
┃ ⚙️ *Setting* : ${feature}
┃ 📡 *Status*  : [ ${turnOn ? 'ACTIVATED ✅' : 'DEACTIVATED 🛑'} ]
┃ 🕒 *Time*    : ${new Date().toLocaleTimeString()}
┃
╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯
${footerNote}`;

  return sendTracked(sock, chatId, { text: card }, { quoted: message });
}

async function agentCommand(sock, chatId, message, value) {
  const sender = message.key.participant || message.key.remoteJid;
  const isOwner = message.key.fromMe || (await isOwnerOrSudo(sender, sock, chatId));
  if (!isOwner) {
    return sendTracked(sock, chatId, { text: '❌ *Permission Denied*\nOnly the bot owner or sudo can toggle `.agent` mode!' }, { quoted: message });
  }

  const data = read();
  const normalizedValue = String(value || '').toLowerCase().trim();

  if (!['on', 'off', 'status', 'enable', 'disable', '1', '0', ''].includes(normalizedValue)) {
    return sendTracked(sock, chatId, { text: 'Usage: *.agent on* (no system prompt) / *.agent off* (use system prompt)' }, { quoted: message });
  }

  if (normalizedValue === 'status' || normalizedValue === '') {
    const isOn = Boolean(data.agentMode);
    const card = `╭━━━〔 🧠 ᴀɢᴇɴᴛ ᴍᴏᴅᴇ 〕━━━╮
┃
┃ 📡 *Agent Mode*    : [ ${isOn ? 'ON 🟢' : 'OFF 🔴'} ]
┃ 📝 *System Prompt* : [ ${isOn ? 'BYPASSED (Disabled)' : 'ACTIVE ✅'} ]
┃
┣━━〔 💡 ᴄᴏᴍᴍᴀɴᴅꜱ 〕━━┫
┃ ✦ *.agent on*  ➔ Disable system prompt (raw AI)
┃ ✦ *.agent off* ➔ Enable system prompt (default)
┃
╰━━━━━━━━━━━━━━━━━━━━━━━━━━╯`;
    return sendTracked(sock, chatId, { text: card }, { quoted: message });
  }

  const turnOn = ['on', 'enable', '1'].includes(normalizedValue);
  data.agentMode = turnOn;
  save(data);

  const card = `╭━━━〔 🧠 ᴀɢᴇɴᴛ ᴍᴏᴅᴇ 〕━━━╮
┃
┃ ${turnOn ? '🟢' : '🔴'} *AGENT MODE: ${turnOn ? 'ON' : 'OFF'}*
┃ 📝 *System Prompt* : ${turnOn ? 'NOT USED (Raw AI Mode)' : 'ACTIVE (Using System Prompt)'}
┃
╰━━━━━━━━━━━━━━━━━━━━━━━━━━╯
${turnOn ? '⚡ System prompt disabled: AI will answer directly without the system prompt.' : '✅ System prompt re-enabled: AI will follow the active system prompt.'}`;

  return sendTracked(sock, chatId, { text: card }, { quoted: message });
}

async function systemPromptCommand(sock, chatId, message) {
  const sender = message.key.participant || message.key.remoteJid;
  const isOwner = message.key.fromMe || (await isOwnerOrSudo(sender, sock, chatId));
  if (!isOwner) {
    return sendTracked(sock, chatId, { text: '❌ *Permission Denied*\nOnly the bot owner or sudo can view the system prompt!' }, { quoted: message });
  }

  const data = read();
  const activePrompt = getActiveSystemPrompt(data);
  const isCustom = Boolean(typeof data.systemPrompt === 'string' && data.systemPrompt.trim());
  const agentOn = Boolean(data.agentMode);

  const card = `╭━━━〔 📝 ᴄᴜʀʀᴇɴᴛ ꜱʏꜱᴛᴇᴍ ᴘʀᴏᴍᴘᴛ 〕━━━╮
┃
┃ 🏷️ *Type*        : ${isCustom ? 'Custom ✏️' : 'Default ⚡'}
┃ 🧠 *Agent Mode*  : ${agentOn ? 'ON 🟢 (Bypassed)' : 'OFF 🔴 (Prompt Active)'}
┃
╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯

${activePrompt}

_Use *.systempromptedit* to edit, or *.systempromptedit reset* to restore default._`;

  return sendTracked(sock, chatId, { text: card }, { quoted: message });
}

function getEditSessionKey(chatId, message) {
  if (message?.key?.fromMe) return `${chatId}::FROM_ME`;
  const sender = (message?.key?.participant || message?.key?.remoteJid || '').split(':')[0];
  return `${chatId}::${sender}`;
}

async function systemPromptEditCommand(sock, chatId, message, rawText = '') {
  const sender = message.key.participant || message.key.remoteJid;
  const isOwner = message.key.fromMe || (await isOwnerOrSudo(sender, sock, chatId));
  if (!isOwner) {
    return sendTracked(sock, chatId, { text: '❌ *Permission Denied*\nOnly the bot owner or sudo can edit the system prompt!' }, { quoted: message });
  }

  const key = getEditSessionKey(chatId, message);
  const inlineArg = String(rawText || '').replace(/^\.systempromptedit\b/i, '').trim();

  if (inlineArg) {
    if (inlineArg.toLowerCase() === 'cancel') {
      pendingSystemPromptEdits.delete(key);
      return sendTracked(sock, chatId, { text: '❌ *System prompt edit cancelled.* Current prompt remains unchanged.' }, { quoted: message });
    }
    if (inlineArg.toLowerCase() === 'reset' || inlineArg.toLowerCase() === 'default') {
      pendingSystemPromptEdits.delete(key);
      const data = read();
      data.systemPrompt = null;
      save(data);
      return sendTracked(sock, chatId, { text: '♻️ *System prompt reset to default.*' }, { quoted: message });
    }

    pendingSystemPromptEdits.delete(key);
    const data = read();
    data.systemPrompt = inlineArg;
    save(data);
    return sendTracked(sock, chatId, {
      text: `✅ *System Prompt Updated!*\n\n${inlineArg}\n\n_${data.agentMode ? 'Note: .agent is currently ON (system prompt bypassed). Use .agent off to activate it.' : 'Active immediately for AI replies.'}_`
    }, { quoted: message });
  }

  pendingSystemPromptEdits.set(key, Date.now());
  const data = read();
  const current = getActiveSystemPrompt(data);

  return sendTracked(sock, chatId, {
    text: `✏️ *System Prompt Editor*\n\n*Current Prompt:*\n${current}\n\nSend the *new system prompt* in your next message.\n• Send *cancel* to keep the current prompt.\n• Send *reset* to restore the default prompt.`
  }, { quoted: message });
}

async function handlePendingSystemPromptEdit(sock, chatId, message, rawText) {
  if (!chatId || !message?.key) return false;
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return false;
  if (isBotGeneratedMessage(message, trimmed)) return false;

  const key = getEditSessionKey(chatId, message);
  const startedAt = pendingSystemPromptEdits.get(key);
  if (!startedAt) return false;

  if (Date.now() - startedAt > EDIT_SESSION_TTL_MS) {
    pendingSystemPromptEdits.delete(key);
    return false;
  }

  // Let .systempromptedit itself re-run via normal command routing
  if (/^\.systempromptedit(\s|$)/i.test(trimmed)) {
    return false;
  }

  const lower = trimmed.toLowerCase();
  if (lower === 'cancel') {
    pendingSystemPromptEdits.delete(key);
    await sendTracked(sock, chatId, { text: '❌ *System prompt edit cancelled.* Current prompt remains unchanged.' }, { quoted: message });
    return true;
  }

  if (lower === 'reset' || lower === 'default') {
    pendingSystemPromptEdits.delete(key);
    const data = read();
    data.systemPrompt = null;
    save(data);
    await sendTracked(sock, chatId, { text: '♻️ *System prompt reset to default.*' }, { quoted: message });
    return true;
  }

  pendingSystemPromptEdits.delete(key);
  const data = read();
  data.systemPrompt = trimmed;
  save(data);

  await sendTracked(sock, chatId, {
    text: `✅ *System Prompt Updated!*\n\n${trimmed}\n\n_${data.agentMode ? 'Note: .agent is currently ON (system prompt bypassed). Use .agent off to activate it.' : 'Active immediately for AI replies.'}_`
  }, { quoted: message });
  return true;
}

function getSenderLabel(message) {
  const push = message?.pushName?.trim();
  const rawJid = message?.key?.participant || message?.key?.remoteJid || '';
  const num = rawJid.split('@')[0].split(':')[0];
  if (push && num) return `${push} (${num})`;
  return push || num || 'User';
}

function extractQuotedText(message) {
  const quoted = message?.message?.extendedTextMessage?.contextInfo?.quotedMessage;
  if (!quoted) return '';
  return (
    quoted.conversation ||
    quoted.extendedTextMessage?.text ||
    quoted.imageMessage?.caption ||
    quoted.videoMessage?.caption ||
    quoted.documentMessage?.caption ||
    quoted.documentWithCaptionMessage?.message?.documentMessage?.caption ||
    ''
  ).trim();
}

function pushChatHistory(chatId, role, content) {
  if (!chatId || !content) return;
  let list = chatHistoryMap.get(chatId);
  if (!list) {
    list = [];
    chatHistoryMap.set(chatId, list);
    if (chatHistoryMap.size > MAX_TRACKED_CHATS) {
      const oldestKey = chatHistoryMap.keys().next().value;
      chatHistoryMap.delete(oldestKey);
    }
  }
  list.push({ role, content });
  if (list.length > MAX_CHAT_HISTORY) {
    list.splice(0, list.length - MAX_CHAT_HISTORY);
  }
}

function recordChatContext(chatId, message, text) {
  if (!chatId || !text || !message?.key) return;
  if (chatId === 'status@broadcast' || chatId.endsWith('@status')) return;
  const trimmed = String(text).trim();
  if (!trimmed || trimmed.startsWith('.')) return;
  if (isBotGeneratedMessage(message, trimmed)) return;

  const senderLabel = message.key.fromMe ? 'Owner' : getSenderLabel(message);
  const quoted = extractQuotedText(message);
  const entryText = quoted
    ? `[${senderLabel} replying to "${quoted.slice(0, 80)}"]: ${trimmed}`
    : `[${senderLabel}]: ${trimmed}`;

  pushChatHistory(chatId, message.key.fromMe ? 'assistant' : 'user', entryText);
}

function hasSasukeTrigger(text) {
  if (!text) return false;
  return SASUKE_TRIGGER_REGEX.test(String(text));
}

function formatAiReply(rawReply) {
  if (!rawReply) return '';
  let clean = String(rawReply)
    .replace(/^(agent\s*sasuke|sasuke)\s*:\s*/i, '')
    .trim();

  if (clean.length > 3800) {
    clean = clean.slice(0, 3780).trim() + '\n...';
  }
  return clean;
}

async function requestAiReply(chatId, message, text, attachment = null) {
  const { url, apiKey, models } = getAiEndpointConfig();
  if (!apiKey) return { ok: false, reason: 'missing_key' };

  const data = read();
  const useSystemPrompt = !Boolean(data.agentMode);
  const history = chatHistoryMap.get(chatId) || [];
  const contextMessages = history.slice(-MAX_CHAT_HISTORY);

  const senderLabel = message?.key?.fromMe ? 'Owner' : getSenderLabel(message);
  const cleanPrompt = String(text || '').trim();

  const messagesPayload = [];
  if (useSystemPrompt) {
    messagesPayload.push({ role: 'system', content: getActiveSystemPrompt(data) });
  }
  messagesPayload.push(...contextMessages);

  let userText = cleanPrompt
    ? `[${senderLabel}]: ${cleanPrompt}`
    : `[${senderLabel}]: Please analyze this attached file.`;

  const quotedText = extractQuotedText(message);
  if (quotedText && !userText.includes(quotedText.slice(0, 40))) {
    userText = `[${senderLabel} replying to "${quotedText.slice(0, 300)}"]: ${cleanPrompt || 'Check this.'}`;
  }

  let hasImage = false;
  if (attachment?.kind === 'document') {
    userText += `\n\n[Attached ${attachment.source} file: "${attachment.fileName}" (${attachment.mimetype}, ${(attachment.sizeBytes / 1024).toFixed(1)} KB)]\n--- FILE CONTENT ---\n${attachment.text}\n--- END FILE CONTENT ---`;
  }

  let finalUserContent = userText;
  if (attachment?.kind === 'image' && attachment.dataUrl) {
    hasImage = true;
    const imgCaptionNote = attachment.caption ? `\n[Image caption: "${attachment.caption}"]` : '';
    finalUserContent = [
      { type: 'text', text: `${userText}${imgCaptionNote}\n(Analyze the attached ${attachment.source} image and answer the user's request.)` },
      { type: 'image_url', image_url: { url: attachment.dataUrl } }
    ];
  }

  // Avoid duplicating the exact trailing text-only entry from history
  const lastEntry = messagesPayload[messagesPayload.length - 1];
  if (!hasImage && !attachment && lastEntry && lastEntry.role !== 'system' && typeof lastEntry.content === 'string' && lastEntry.content.endsWith(cleanPrompt) && cleanPrompt) {
    // History already ends with this exact user text; convert to user role if it was Owner
    if (lastEntry.role === 'assistant') {
      messagesPayload[messagesPayload.length - 1] = { role: 'user', content: finalUserContent };
    }
  } else {
    messagesPayload.push({ role: 'user', content: finalUserContent });
  }

  let visionRejected = false;
  let lastErrorMsg = '';

  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await axios.post(
          url,
          {
            model,
            messages: messagesPayload,
            max_tokens: 1000,
            temperature: 0.7
          },
          {
            timeout: 35000,
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`
            }
          }
        );

        const rawAnswer = response.data?.choices?.[0]?.message?.content;
        const formatted = formatAiReply(rawAnswer);
        if (formatted) return { ok: true, answer: formatted };
      } catch (err) {
        const status = err?.response?.status;
        const errDataMsg = err?.response?.data?.error?.message || err.message || '';
        const code = err?.response?.data?.error?.code;
        lastErrorMsg = errDataMsg;

        if (hasImage && (status === 400 || status === 422 || /image|vision|multimodal|content/i.test(errDataMsg))) {
          visionRejected = true;
        }

        if ((status === 429 || status === 503 || code === 'upstream_busy') && attempt === 0) {
          await new Promise(r => setTimeout(r, 1800));
          continue;
        }
        console.error(`[AgentSasuke AI] (${model}) error:`, errDataMsg);
        break;
      }
    }
  }

  if (visionRejected) {
    return {
      ok: false,
      reason: 'vision_unsupported',
      error: '⚠️ The currently configured AI model does not support reading images directly. Try sending a text/document file (PDF, TXT, DOCX, code) or set a vision-capable `AI_MODEL`.'
    };
  }

  return { ok: false, reason: 'api_error', error: lastErrorMsg };
}

async function handleAutoReply(sock, chatId, message, text, opts = {}) {
  try {
    if (!chatId || !message?.key) return false;
    if (chatId === 'status@broadcast' || chatId.endsWith('@status')) return false;

    const trimmed = String(text || '').trim();
    if (isBotGeneratedMessage(message, trimmed)) return false;

    const forceAi = Boolean(opts.forceAi);
    const effectiveText = opts.explicitQuery !== undefined ? String(opts.explicitQuery).trim() : trimmed;

    if (!forceAi) {
      if (!trimmed || trimmed.startsWith('.') || /^\/(disconnect|sessions|makeowner)\b/i.test(trimmed)) {
        return false;
      }
      // Record incoming / owner chat messages into context
      recordChatContext(chatId, message, trimmed);
    }

    const data = read();
    const triggeredByWord = hasSasukeTrigger(effectiveText);
    const autoReplyOn = Boolean(data.autoreply);
    const fromMe = Boolean(message.key.fromMe);

    // Reply rules:
    // - Explicit .ai / .bot <query> (forceAi): reply for both accounts.
    // - Trigger words (sasuke/saske/agent/bot): reply for BOTH fromMe and incoming!
    // - Autoreply ON: reply to all incoming messages (!fromMe), and to self-chat when fromMe.
    const shouldReply = forceAi
      || triggeredByWord
      || (autoReplyOn && (!fromMe || isSelfChat(sock, chatId)));

    if (!shouldReply) {
      return false;
    }

    const msgId = message.key.id;
    const dedupeKey = forceAi && msgId ? `cmd:${msgId}` : msgId;
    if (dedupeKey && repliedMsgIds.has(dedupeKey)) return false;
    if (inFlightReplyChats.has(chatId)) return false;

    if (dedupeKey) {
      repliedMsgIds.set(dedupeKey, Date.now());
      if (repliedMsgIds.size > 500) {
        const firstKey = repliedMsgIds.keys().next().value;
        repliedMsgIds.delete(firstKey);
      }
    }

    const { apiKey } = getAiEndpointConfig();
    if (!apiKey) {
      const sender = message.key.participant || message.key.remoteJid;
      const senderIsOwner = fromMe || (await isOwnerOrSudo(sender, sock, chatId));
      if (senderIsOwner) {
        const now = Date.now();
        const lastSent = missingKeyNotifiedAt.get(chatId) || 0;
        if (forceAi || now - lastSent >= MISSING_KEY_COOLDOWN_MS) {
          missingKeyNotifiedAt.set(chatId, now);
          if (missingKeyNotifiedAt.size > 200) {
            const firstChat = missingKeyNotifiedAt.keys().next().value;
            missingKeyNotifiedAt.delete(firstChat);
          }
          await sendTracked(sock, chatId, { text: getMissingAiEnvNotice() }, { quoted: message });
        }
      } else if (forceAi) {
        await sendTracked(sock, chatId, { text: '⚠️ AI is not configured yet by the bot owner.' }, { quoted: message });
      }
      return false;
    }

    // Check if an image or document is attached directly or quoted
    let attachment = null;
    if (findAttachmentInMessage(message)) {
      try {
        attachment = await extractAiAttachment(message);
      } catch (fileErr) {
        await sendTracked(sock, chatId, { text: `❌ *Could not read attached file:* ${fileErr.message}` }, { quoted: message });
        return true;
      }
    }

    // Require at least text or an attachment
    if (!effectiveText && !attachment) {
      return false;
    }

    inFlightReplyChats.add(chatId);
    try {
      try {
        await sock.sendPresenceUpdate('composing', chatId);
      } catch (_) {}

      const result = await requestAiReply(chatId, message, effectiveText, attachment);
      if (!result?.ok) {
        if (result?.reason === 'vision_unsupported' && result?.error) {
          await sendTracked(sock, chatId, { text: result.error }, { quoted: message });
          return true;
        }
        if (forceAi) {
          await sendTracked(sock, chatId, { text: '⚠️ AI service is temporarily busy. Please try again in a few seconds.' }, { quoted: message });
          return true;
        }
        return false;
      }

      pushChatHistory(chatId, 'assistant', result.answer);
      await sendTracked(sock, chatId, { text: result.answer }, { quoted: message, skipFooter: true });
      return true;
    } finally {
      inFlightReplyChats.delete(chatId);
    }
  } catch (error) {
    console.error('[autoreply]', error.message);
    return false;
  }
}

async function handleAiCommand(sock, chatId, message, query) {
  const cleanQuery = String(query || '').trim();
  const hasAttachment = Boolean(findAttachmentInMessage(message));
  const hasQuotedText = Boolean(extractQuotedText(message));

  if (!cleanQuery && !hasAttachment && !hasQuotedText) {
    return sendTracked(sock, chatId, {
      text: `🤖 *Agent Sasuke AI*\n\n*Usage:*\n• \`.ai <your question or task>\`\n• \`.bot <your question or task>\`\n• Reply to any file/image/message with \`.ai check this\` or mention *sasuke*\n• Upload any document/image with caption \`.ai summarize\` or \`sasuke explain\``
    }, { quoted: message });
  }

  return handleAutoReply(sock, chatId, message, cleanQuery || 'Please check and analyze this.', {
    forceAi: true,
    explicitQuery: cleanQuery || 'Please check and analyze this.'
  });
}

async function handlePresence(sock, message) {
  try {
    if (!sock || !message?.key?.id) return;
    const data = read();

    // Handle autoseen (mark message as read)
    if (data.autoseen && !message.key.fromMe) {
      try {
        const key = {
          remoteJid: message.key.remoteJid,
          id: message.key.id,
          fromMe: false
        };
        if (message.key.remoteJid?.endsWith('@g.us') && message.key.participant) {
          key.participant = message.key.participant;
        }
        await sock.readMessages([key]);
      } catch (_) {}
    }

    // Handle autoonline (send presence)
    if (data.autoonline && message.key.remoteJid) {
      try {
        await sock.sendPresenceUpdate('available', message.key.remoteJid);
      } catch (_) {}
    }
  } catch (_) {}
}

module.exports = {
  read,
  save,
  toggle,
  agentCommand,
  systemPromptCommand,
  systemPromptEditCommand,
  handlePendingSystemPromptEdit,
  handleAutoReply,
  handleAiCommand,
  handlePresence,
  syncAutoseen,
  recordChatContext,
  hasSasukeTrigger,
  formatAiReply,
  getActiveSystemPrompt,
  getAiEndpointConfig,
  getMissingAiEnvNotice,
  DEFAULT_SYSTEM_PROMPT,
  chatHistoryMap,
  pendingSystemPromptEdits
};
