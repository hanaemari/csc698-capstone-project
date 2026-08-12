const form = document.getElementById("chat-form");
const questionInput = document.getElementById("question");
const messagesEl = document.getElementById("messages");
const sendBtn = document.getElementById("send-btn");
const resetBtn = document.getElementById("reset-btn");

// The intro bubble is restored verbatim when the conversation is reset.
const introHtml = messagesEl.innerHTML;

// ------------------------------------------------------
// Helpers
// ------------------------------------------------------
function escapeHtml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function smoothScrollBottom() {
  messagesEl.scrollTo({
    top: messagesEl.scrollHeight,
    behavior: "smooth"
  });
}

// Only allow real web links through — the URL comes from the corpus, but the
// server could be swapped out, so don't hand innerHTML a javascript: href.
function safeUrl(url) {
  if (typeof url !== "string") return null;
  try {
    const parsed = new URL(url, window.location.origin);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.href
      : null;
  } catch {
    return null;
  }
}

// Sources may be plain strings ("CDC") or objects ({ name, title, url }).
function renderSource(source) {
  if (typeof source === "string") {
    return `<li><strong>${escapeHtml(source)}</strong></li>`;
  }
  if (!source || typeof source !== "object") return "";

  const name = escapeHtml(source.name || source.title || "Source");
  const title = source.title && source.title !== source.name
    ? ` — ${escapeHtml(source.title)}`
    : "";
  const href = safeUrl(source.url);

  if (!href) {
    return `<li><strong>${name}</strong>${title}</li>`;
  }
  return `<li><a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"><strong>${name}</strong>${title}</a></li>`;
}

// Backend returns 0-2 suggestions; render them as chips that fill the textarea.
function renderFollowUps(followUps) {
  if (!Array.isArray(followUps)) return "";

  const chips = followUps
    .filter((q) => typeof q === "string" && q.trim().length > 0)
    .slice(0, 2)
    .map((q) => {
      const text = escapeHtml(q.trim());
      return `<button type="button" class="follow-up" data-question="${text}">${text}</button>`;
    })
    .join("");

  if (!chips) return "";

  return `
    <div class="follow-ups-block">
      <span class="follow-ups-label">Suggested follow-ups</span>
      <div class="follow-ups">${chips}</div>
    </div>
  `;
}

function appendMessage(text, who, extraHtml = "") {
  const bubble = document.createElement("div");
  bubble.classList.add("bubble", who);

  if (who === "user") {
    bubble.innerHTML = `<p>${escapeHtml(text)}</p>${extraHtml}`;
  } else {
    bubble.innerHTML = `${text}${extraHtml}`;
  }

  messagesEl.appendChild(bubble);
  smoothScrollBottom();
  return bubble;
}

// ------------------------------------------------------
// Submit handler
// ------------------------------------------------------
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const question = questionInput.value.trim();
  if (!question) return;

  // Show user message
  appendMessage(question, "user");

  // Clear input
  questionInput.value = "";
  sendBtn.disabled = true;

  // Typing indicator: just "..." bubble
  const thinkingBubble = document.createElement("div");
  thinkingBubble.classList.add("bubble", "bot", "thinking");
  messagesEl.appendChild(thinkingBubble);
  smoothScrollBottom();

  try {
    const res = await fetch("/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question })
    });

    if (!res.ok) throw new Error(`Server responded with ${res.status}`);

    const data = await res.json();

    // Remove typing indicator
    thinkingBubble.remove();

    // Sources block (just org names)
    const sourcesBlock =
      Array.isArray(data.sources) && data.sources.length
        ? `
        <div class="sources-block">
          <span class="sources-label">Sources</span>
          <ul class="sources">
            ${data.sources.map(renderSource).join("")}
          </ul>
        </div>
      `
        : "";

    const disclaimerBlock = data.disclaimer
      ? `<p class="disclaimer-inline">${escapeHtml(data.disclaimer)}</p>`
      : "";

    const answerHtml = data.answer || "<p>Sorry, I could not generate an answer.</p>";
    const followUpsBlock = renderFollowUps(data.followUps);

    appendMessage(
      answerHtml + followUpsBlock + sourcesBlock + disclaimerBlock,
      "bot"
    );
  } catch (err) {
    console.error(err);
    thinkingBubble.remove();
    appendMessage(
      "Sorry, something went wrong while contacting the server. Please try again.",
      "bot"
    );
  } finally {
    sendBtn.disabled = false;
    questionInput.focus();
  }
});

// ------------------------------------------------------
// Follow-up chips: delegated so chips in older messages keep working
// ------------------------------------------------------
messagesEl.addEventListener("click", (event) => {
  const chip = event.target.closest(".follow-up");
  if (!chip) return;

  questionInput.value = chip.dataset.question || chip.textContent.trim();
  questionInput.focus();
});

// ------------------------------------------------------
// Enter to send, Shift+Enter for new line (ChatGPT-style)
// ------------------------------------------------------
questionInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    form.requestSubmit();
  }
});

// ------------------------------------------------------
// Reset: clear server-side conversation memory + the chat log
// ------------------------------------------------------
resetBtn.addEventListener("click", async () => {
  resetBtn.disabled = true;
  try {
    const res = await fetch("/reset", { method: "POST" });
    if (!res.ok) throw new Error(`Server responded with ${res.status}`);

    messagesEl.innerHTML = introHtml;
    questionInput.value = "";
  } catch (err) {
    console.error(err);
    appendMessage(
      "<p>Could not reset the conversation. Please try again.</p>",
      "bot"
    );
  } finally {
    resetBtn.disabled = false;
    questionInput.focus();
  }
});