
// YUMBI Support Operations dashboard - data pull
// Runs inside GitHub Actions on a schedule. Writes data.json for the page to read.
//
// PRIVACY RULE:
// LiveChat and Zoho retrieve aggregate figures.
// Euphoria call records are processed in memory only.
// No customer or agent names, emails, phone numbers, recordings or raw
// call records are saved to data.json.
// Error messages are kept short and never include API keys or raw responses.

const fs = require("fs");

const TZ = "Africa/Johannesburg";
const TZ_OFFSET = "+02:00";
const env = (k, d = null) => (process.env[k] && process.env[k].trim()) || d;

class SourceError extends Error {}

async function call(url, opts, source) {
  let res;
  try {
    res = await fetch(url, opts);
  } catch (e) {
    throw new SourceError(source + ": could not connect");
  }
  if (!res.ok) throw new SourceError(source + ": responded " + res.status);
  return res.json();
}

const num = v =>
  (v === null || v === undefined || isNaN(Number(v))) ? null : Number(v);

/* ---------- dates (South African time) ---------- */

function todayInTZ() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function addDays(ymd, n) {
  const d = new Date(ymd + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// "2026-11-27" -> "27-11-2026" (the format Zoho's dashboards API expects)
function toDDMMYYYY(ymd) {
  const p = ymd.split("-");
  return p[2] + "-" + p[1] + "-" + p[0];
}

const HISTORY_DAYS = Math.max(
  1,
  Math.min(365, Number(env("HISTORY_DAYS", "90")) || 90)
);

/* ---------- LiveChat (Reports API v3.6), one figure per day ---------- */

// Bot vs agent is split by LiveChat TAG (tag names only, never agent names or
// emails). Set LIVECHAT_AGENT_TAGS to the tag(s) that mark chats a person handled.
// Returns daily aggregate figures.

async function liveChatDaily(from, to, errors) {
  const acc = env("LIVECHAT_ACCOUNT_ID");
  const tok = env("LIVECHAT_TOKEN");

  if (!acc || !tok) {
    throw new SourceError("LiveChat: keys not set up yet");
  }

  const auth = "Basic " + Buffer.from(acc + ":" + tok).toString("base64");
  const headers = {
    Authorization: auth,
    "Content-Type": "application/json"
  };

  // 30-day blocks, one report at a time.
  const chunks = [];

  for (let start = from; start <= to; start = addDays(start, 30)) {
    const end = addDays(start, 29) < to ? addDays(start, 29) : to;
    chunks.push([start, end]);
  }

  async function report(action, extra, label, onlyFrom) {
    const merged = {};

    for (const [s0, e0] of chunks) {
      if (onlyFrom && e0 < onlyFrom) continue;

      let res;

      try {
        res = await fetch(
          "https://api.livechatinc.com/v3.6/reports/chats/" + action,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              distribution: "day",
              timezone: TZ,
              filters: Object.assign({
                from: s0 + "T00:00:00" + TZ_OFFSET,
                to: e0 + "T23:59:59" + TZ_OFFSET
              }, extra || {})
            })
          }
        );
      } catch (e) {
        errors.push("LiveChat " + label + ": could not connect");
        return null;
      }

      if (!res.ok) {
        let why = "";
        try {
          const j = await res.json();
          const er = (j && j.error) || {};
          why = [er.type, er.message].filter(Boolean).join(" - ").slice(0, 160);
        } catch (e) {}

        errors.push(
          "LiveChat " + label + ": responded " + res.status +
          (why ? " (" + why + ")" : "")
        );
        return null;
      }

      const j = await res.json();
      Object.assign(merged, (j && j.records) || {});
    }

    return merged;
  }

  // Print LiveChat group names and aggregate chat counts for setup.
  try {
    const recent = addDays(to, -29);
    const perDay = await report("groups", null, "group list", recent) || {};
    const counts = {};

    for (const [d, g] of Object.entries(perDay)) {
      if (d >= recent) {
        for (const [id, n] of Object.entries(g || {})) {
          counts[id] = (counts[id] || 0) + (Number(n) || 0);
        }
      }
    }

    let names = {};

    try {
      const res = await fetch(
        "https://api.livechatinc.com/v3.6/configuration/action/list_groups",
        {
          method: "POST",
          headers,
          body: "{}"
        }
      );

      if (res.ok) {
        for (const g of (await res.json()) || []) {
          names[g.id] = g.name;
        }
      }
    } catch (e) {}

    console.log("LiveChat groups, chats in the last 30 days:");

    for (const [id, n] of Object.entries(counts).sort((x, y) => y[1] - x[1])) {
      console.log(
        "  Group " + id +
        (names[id] ? " (" + names[id] + ")" : "") +
        ": " + n + " chats"
      );
    }
  } catch (e) {}

  // Print LiveChat tag names and aggregate chat counts.
  try {
    const res = await fetch(
      "https://api.livechatinc.com/v3.6/reports/tags/chat_usage",
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          timezone: TZ,
          filters: {
            from: addDays(to, -29) + "T00:00:00" + TZ_OFFSET,
            to: to + "T23:59:59" + TZ_OFFSET
          }
        })
      }
    );

    if (res.ok) {
      const j = await res.json();
      console.log("LiveChat tags, chats in the last 30 days:");

      const list = Object.entries((j && j.records) || {})
        .sort((x, y) => y[1] - x[1]);

      if (!list.length) console.log("  (no tagged chats)");

      for (const [tag, n] of list) {
        console.log("  " + tag + ": " + n + " chats");
      }
    } else {
      console.log("LiveChat tags: could not list (responded " + res.status + ")");
    }
  } catch (e) {}

  const groupIds = (env("LIVECHAT_AGENT_GROUP_IDS", "") || "")
    .split(",")
    .map(x => parseInt(x.trim(), 10))
    .filter(n => !isNaN(n));

  const agentTags = (env("LIVECHAT_AGENT_TAGS", "chatbot-transfer") || "")
    .split(",")
    .map(x => x.trim())
    .filter(Boolean);

  const agentFilter = agentTags.length
    ? { tags: { values: agentTags } }
    : groupIds.length
      ? { groups: { values: groupIds } }
      : null;

  if (!agentFilter) {
    errors.push(
      "LiveChat: bot and agent figures need the LIVECHAT_AGENT_TAGS setting"
    );
  }

  const all = await report("total_chats", null, "total chats");
  const allRatings = await report("ratings", null, "ratings");
  const agentChats = agentFilter
    ? await report("total_chats", agentFilter, "agent chats")
    : null;
  const agentRatings = agentFilter
    ? await report("ratings", agentFilter, "agent ratings")
    : null;

  if (!all && !allRatings) {
    throw new SourceError(errors.pop() || "LiveChat: no data returned");
  }

  const day = (rec, d, key) =>
    rec ? (Number(rec[d] && rec[d][key]) || 0) : null;

  const minus = (x, y) =>
    (x === null || y === null) ? null : Math.max(0, x - y);

  const out = {};

  for (let d = from; d <= to; d = addDays(d, 1)) {
    const agent = day(agentChats, d, "total");
    const aGood = day(agentRatings, d, "good");
    const aBad = day(agentRatings, d, "bad");

    out[d] = {
      total: day(all, d, "total"),
      agent: agent,
      bot: minus(day(all, d, "total"), agent),
      agent_good: aGood,
      agent_bad: aBad,
      bot_good: minus(day(allRatings, d, "good"), aGood),
      bot_bad: minus(day(allRatings, d, "bad"), aBad),
      all_good: day(allRatings, d, "good"),
      all_bad: day(allRatings, d, "bad")
    };
  }

  return out;
}

/* ---------- Zoho Desk (current backlog snapshot) ---------- */

const DEFAULT_ZOHO_STATUSES =
  "Open,Waiting on Customer,Waiting on Brand,Waiting on Third Party,Waiting on Platform Support,Waiting on Config,Waiting on Finance,Queued Queries,Escalated";

const ZOHO_STATUSES = (env("ZOHO_STATUSES", DEFAULT_ZOHO_STATUSES) || "")
  .split(",")
  .map(s => s.trim())
  .filter(Boolean);

function durationToHours(v) {
  if (v === null || v === undefined) return null;

  if (typeof v === "number" && !isNaN(v)) {
    return Math.round(v / 3600 * 10) / 10;
  }

  if (typeof v === "string") {
    const m = v.match(/(\d+)\s*:\s*(\d+)/);
    if (m) {
      return Math.round((Number(m[1]) + Number(m[2]) / 60) * 10) / 10;
    }
  }

  return null;
}

async function zohoAvgTime(dc, authHeaders, path, label) {
  try {
    const resp = await call(
      "https://desk.zoho." + dc + path,
      { headers: authHeaders },
      "Zoho " + label
    );

    const field = (env("ZOHO_TIME_BASIS", "system") === "agent")
      ? "totalAvgAgentTime"
      : "totalAvgSystemTime";

    const raw = resp && resp[field];
    console.log("Zoho " + label + " " + field + ": " + raw);

    return durationToHours(raw);
  } catch (e) {
    console.log(
      "Zoho " + label + ": " +
      (e instanceof SourceError ? e.message : "could not fetch")
    );
    return null;
  }
}

async function zohoSnapshot() {
  const id = env("ZOHO_CLIENT_ID");
  const secret = env("ZOHO_CLIENT_SECRET");
  const refresh = env("ZOHO_REFRESH_TOKEN");
  const org = env("ZOHO_ORG_ID");

  if (!id || !secret || !refresh || !org) {
    throw new SourceError("Zoho: keys not set up yet");
  }

  const dc = env("ZOHO_DC", "com");

  const login = await call(
    "https://accounts.zoho." + dc + "/oauth/v2/token?" +
      new URLSearchParams({
        refresh_token: refresh,
        client_id: id,
        client_secret: secret,
        grant_type: "refresh_token"
      }),
    { method: "POST" },
    "Zoho login"
  );

  if (!login.access_token) {
    throw new SourceError(
      "Zoho login: no access granted - check the refresh token and ZOHO_DC"
    );
  }

  const authHeaders = {
    Authorization: "Zoho-oauthtoken " + login.access_token,
    orgId: org
  };

  // Count tickets grouped by status, scoped to Customer Support.
  const deptId = env("ZOHO_DEPARTMENT_ID", "846539000000979939");
  const params = new URLSearchParams({ field: "status" });

  if (deptId) params.set("departmentId", deptId);

  console.log("Zoho department filter:", deptId);

  const counts = await call(
    "https://desk.zoho." + dc + "/api/v1/ticketsCountByFieldValues?" + params,
    { headers: authHeaders },
    "Zoho"
  );

  const countOf = (field, name) => {
    const list = Array.isArray(counts[field]) ? counts[field] : [];
    const hit = list.find(
      x => String(x.value || "").toLowerCase() === name.toLowerCase()
    );
    return hit ? num(hit.count) : 0;
  };

  const statuses = ZOHO_STATUSES.map(label => ({
    label: label,
    count: countOf("status", label)
  }));

  console.log("Zoho snapshot:", JSON.stringify(statuses));

  const deptQ = deptId ? "&departmentId=" + deptId : "";
  const today = todayInTZ();

  const windows = {
    today: [today, today],
    yesterday: [addDays(today, -1), addDays(today, -1)],
    last7: [addDays(today, -6), today],
    last30: [addDays(today, -29), today],
    month: [today.slice(0, 8) + "01", today]
  };

  const metrics = {};

  for (const key of Object.keys(windows)) {
    const span =
      "&duration=CUSTOM_IN_DATE&startDate=" +
      toDDMMYYYY(windows[key][0]) +
      "&endDate=" +
      toDDMMYYYY(windows[key][1]);

    const first_response = await zohoAvgTime(
      dc,
      authHeaders,
      "/api/v1/dashboards/responseTime?isFirstResponse=true&groupBy=date" +
        deptQ + span,
      key + " first response"
    );

    const resolution = await zohoAvgTime(
      dc,
      authHeaders,
      "/api/v1/dashboards/ticketsResolutionTime?groupBy=date" +
        deptQ + span,
      key + " resolution"
    );

    metrics[key] = {
      first_response: first_response,
      resolution: resolution
    };
  }

  console.log("Zoho metrics (hours):", JSON.stringify(metrics));

  return {
    statuses: statuses,
    metrics: metrics
  };
}


/* ---------- Euphoria ---------- */

// Uses the confirmed GetRouteTagQueueCalls API action.
// Call records are processed in memory only.
// Only daily aggregate figures are saved to data.json.

const EUPHORIA_URL = "https://api.euphoria.co.za/Euphoria.Api.aspx";
const EUPHORIA_QUEUE = env("EUPHORIA_QUEUE_NAME", "Support");
const EUPHORIA_PAGE_SIZE = 100;

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function xmlDecode(value) {
  return String(value)
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

async function euphoriaRequest(action, parameters = "") {
  const tenant = env("EUPHORIA_TENANT_NAME");
  const apiKey = env("EUPHORIA_API_KEY");

  if (!tenant || !apiKey) {
    throw new SourceError("Euphoria: credentials not set up yet");
  }

  const body =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    "<XML>" +
      "<Tenant>" +
        "<Name>" + xmlEscape(tenant) + "</Name>" +
        "<Auth>" + xmlEscape(apiKey) + "</Auth>" +
      "</Tenant>" +
      "<ActionName>" + xmlEscape(action) + "</ActionName>" +
      parameters +
    "</XML>";

  let response;

  try {
    response = await fetch(EUPHORIA_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/xml; charset=UTF-8"
      },
      body
    });
  } catch (e) {
    throw new SourceError("Euphoria: could not connect");
  }

  if (!response.ok) {
    throw new SourceError("Euphoria: responded " + response.status);
  }

  const xml = await response.text();

  // Never log the raw XML or API response.
  if (/<Error\b/i.test(xml) || /Incorrect Input Parameters/i.test(xml)) {
    throw new SourceError("Euphoria: API rejected the request");
  }

  return xml;
}

// Extract XML tag content correctly, including CDATA.
function euphoriaTag(xml, tag) {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const match = xml.match(
    new RegExp(
      "<" + escaped + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + escaped + ">",
      "i"
    )
  );

  if (!match) return "";

  const content = match[1]
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, "");

  return xmlDecode(content);
}

// Read the number of records reported by the API.
function euphoriaTotalRows(xml) {
  let match = xml.match(/\bTotalRows\s*=\s*["'](\d+)["']/i);

  if (match) return Number(match[1]);

  match = xml.match(/<TotalRows[^>]*>\s*(\d+)\s*<\/TotalRows>/i);

  return match ? Number(match[1]) : null;
}

// Extract individual QueueLog records from the response.
function euphoriaQueueLogs(xml) {
  return [...xml.matchAll(
    /<QueueLog\b[^>]*>([\s\S]*?)<\/QueueLog>/gi
  )].map(match => match[1]);
}

// Read event names and timestamps from each QueueEvent.
function euphoriaEvents(queueLog) {
  return [...queueLog.matchAll(
    /<QueueEvent\b[^>]*>([\s\S]*?)<\/QueueEvent>/gi
  )]
    .map(match => ({
      name: euphoriaTag(match[1], "Event").toUpperCase(),
      dateTime: euphoriaTag(match[1], "DateTime")
    }))
    .filter(event => event.name);
}

async function euphoriaSnapshot(from, to) {
  // Unique call IDs are stored in memory only.
  const calls = new Map();

  let startAt = 0;
  let totalRows = null;
  let pagesFetched = 0;

  const diagnostics = {
    records: 0,
    queueMatched: 0,
    inbound: 0,
    uniqueIdFound: 0,
    enteredQueue: 0,
    connected: 0,
    abandoned: 0,
    missingEntryTimestamp: 0
  };

  const queueNames = {};
  const directions = {};

  // Retrieve all pages from Euphoria.
  while (true) {
    const parameters =
      "<queueName>" + xmlEscape(EUPHORIA_QUEUE) + "</queueName>" +
      "<pageSize>" + EUPHORIA_PAGE_SIZE + "</pageSize>" +
      "<startAt>" + startAt + "</startAt>" +
      "<startDate>" + xmlEscape(from) + "</startDate>" +
      "<endDate>" + xmlEscape(to) + "</endDate>";

    const xml = await euphoriaRequest(
      "GetRouteTagQueueCalls",
      parameters
    );

    if (totalRows === null) {
      totalRows = euphoriaTotalRows(xml);
    }

    const records = euphoriaQueueLogs(xml);

    if (
      records.length === 0 &&
      totalRows !== null &&
      startAt < totalRows
    ) {
      throw new SourceError(
        "Euphoria: pagination returned no records"
      );
    }

    for (const record of records) {
      diagnostics.records++;

      const queueName = euphoriaTag(record, "QueueName");
      const direction = euphoriaTag(record, "Direction").toLowerCase();
      const uniqueId = euphoriaTag(record, "uniqueid");

      // Aggregate diagnostics only.
      const queueKey = queueName || "(not found)";
      const directionKey = direction || "(not found)";

      queueNames[queueKey] = (queueNames[queueKey] || 0) + 1;
      directions[directionKey] = (directions[directionKey] || 0) + 1;

      // The requested queue is Support.
      // Euphoria returns its internal queue as Support-Yumbi.
      const correctQueue =
        queueName === EUPHORIA_QUEUE ||
        queueName.startsWith(EUPHORIA_QUEUE + "-");

      if (correctQueue) diagnostics.queueMatched++;
      if (direction === "inbound") diagnostics.inbound++;
      if (uniqueId) diagnostics.uniqueIdFound++;

      if (!correctQueue || direction !== "inbound" || !uniqueId) {
        continue;
      }

      const events = euphoriaEvents(record);

      if (!calls.has(uniqueId)) {
        calls.set(uniqueId, {
          events: new Set(),
          enteredAt: null
        });
      }

      const savedCall = calls.get(uniqueId);

      for (const event of events) {
        savedCall.events.add(event.name);

        // Use the ENTERQUEUE timestamp to determine the call's date.
        // Euphoria returns this timestamp in South African local time.
        if (
          event.name === "ENTERQUEUE" &&
          /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(event.dateTime)
        ) {
          if (
            !savedCall.enteredAt ||
            event.dateTime < savedCall.enteredAt
          ) {
            savedCall.enteredAt = event.dateTime;
          }
        }
      }
    }

    pagesFetched++;

    console.log(
      "Euphoria: processed page " + pagesFetched +
      " (" + records.length + " records)"
    );

    // Stop when all reported records have been retrieved.
    if (
      totalRows !== null &&
      startAt + records.length >= totalRows
    ) {
      break;
    }

    // If TotalRows is absent, a short page indicates the final page.
    if (records.length < EUPHORIA_PAGE_SIZE) {
      break;
    }

    startAt += EUPHORIA_PAGE_SIZE;

    if (pagesFetched >= 1000) {
      throw new SourceError(
        "Euphoria: pagination safety limit reached"
      );
    }
  }

  // Create a daily aggregate for every date in the reporting period.
  const daily = {};

  for (let date = from; date <= to; date = addDays(date, 1)) {
    daily[date] = {
      received: 0,
      answered: 0,
      abandoned: 0
    };
  }

  // Assign each unique call to its ENTERQUEUE date.
  for (const call of calls.values()) {
    const events = call.events;

    const entered = events.has("ENTERQUEUE");
    const connected = events.has("CONNECT");
    const gaveUp = events.has("ABANDON");

    if (entered) diagnostics.enteredQueue++;
    if (connected) diagnostics.connected++;
    if (gaveUp) diagnostics.abandoned++;

    if (!entered || !call.enteredAt) {
      diagnostics.missingEntryTimestamp++;
      continue;
    }

    const date = call.enteredAt.slice(0, 10);

    if (!daily[date]) {
      continue;
    }

    // Every call entering the queue counts as received.
    daily[date].received++;

    // CONNECT means the call was answered.
    if (connected) {
      daily[date].answered++;
    }

    // ABANDON counts only when the call was not answered.
    if (gaveUp && !connected) {
      daily[date].abandoned++;
    }
  }

  // Calculate overall totals from the daily figures.
  const totals = {
    total: 0,
    answered: 0,
    abandoned: 0
  };

  for (const figures of Object.values(daily)) {
    totals.total += figures.received;
    totals.answered += figures.answered;
    totals.abandoned += figures.abandoned;
  }

  console.log(
    "Euphoria diagnostic counts:",
    JSON.stringify(diagnostics)
  );

  console.log(
    "Euphoria queue names:",
    JSON.stringify(queueNames)
  );

  console.log(
    "Euphoria directions:",
    JSON.stringify(directions)
  );

  console.log(
    "Euphoria daily totals:",
    JSON.stringify(totals)
  );

  return {
    queue: EUPHORIA_QUEUE,
    period: { from, to },
    analytics: totals,
    daily: daily,
    agents_logged_on: null
  };
}

/* ---------- run ---------- */

const safe = e => (
  e instanceof SourceError
    ? e.message
    : "Unexpected error while pulling data"
);

(async () => {
  const to = todayInTZ();
  const from = addDays(to, -(HISTORY_DAYS - 1));

  const out = {
    generated_at: new Date().toISOString(),
    history: { from, to },
    daily: {},
    zoho: {},
    euphoria: {},
    errors: {
      euphoria: [],
      chat: [],
      zoho: []
    }
  };

  // LiveChat
  try {
    const chat = await liveChatDaily(from, to, out.errors.chat);

    for (const [d, c] of Object.entries(chat)) {
      out.daily[d] = { chat: c };
    }
  } catch (e) {
    out.errors.chat.push(safe(e));
  }

  // Zoho Desk
  try {
    out.zoho = await zohoSnapshot();
  } catch (e) {
    out.errors.zoho.push(safe(e));
  }

  // Euphoria
  try {
    out.euphoria = await euphoriaSnapshot(from, to);
  } catch (e) {
    out.errors.euphoria.push(safe(e));
  }

  // Write dashboard data.
  fs.writeFileSync("data.json", JSON.stringify(out));

  console.log(
    "data.json written: " +
    Object.keys(out.daily).length +
    " days of chat figures"
  );
})();
