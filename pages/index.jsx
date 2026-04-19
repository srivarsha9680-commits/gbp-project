import { useState, useRef, useEffect, useCallback, useMemo } from "react";

// ─────────────────────────────────────────────
// JSDOC TYPES
// ─────────────────────────────────────────────
/**
 * @typedef {"text"|"select"|"multi"} QuestionType
 * @typedef {"critical"|"warning"|"good"|"excellent"} StatusLabel
 */

/**
 * @typedef {Object} Question
 * @property {string} id
 * @property {string} label
 * @property {QuestionType} type
 * @property {string} [placeholder]
 * @property {number} [minLen]
 * @property {string[]} [options]
 * @property {string} [note]
 */

/**
 * @typedef {Object} SectionScore
 * @property {number} score
 * @property {StatusLabel} status
 */

/**
 * @typedef {Object} Scores
 * @property {number} overall
 * @property {number} freshnessBonus
 * @property {Record<string, SectionScore>} sections
 */

/**
 * @typedef {Object} SectionInsight
 * @property {string[]} findings
 * @property {string[]} recommendations
 */

/**
 * @typedef {Object} Insights
 * @property {Record<string, SectionInsight>} sections
 * @property {string[]} topPriorities
 * @property {string[]} quickWins
 * @property {string[]} strengths
 * @property {string} estimatedImpact
 */

/**
 * @typedef {Object} ChatMessage
 * @property {"user"|"assistant"} role
 * @property {string} content
 */

// ─────────────────────────────────────────────
// CONFIG
// ─────────────────────────────────────────────
const AI_ENDPOINT = "/api/ai-chat";
const STORAGE_VERSION = "v3";
const STORAGE_KEY = `gbp_self_assessment_${STORAGE_VERSION}`;
const SCORES_KEY = `gbp_last_scores_${STORAGE_VERSION}`;

const MAX_CHAT_MESSAGES = 20;
const AI_TIMEOUT_MS = 45000;

const SR_ONLY = {
  position: "absolute", width: 1, height: 1, padding: 0, margin: -1,
  overflow: "hidden", clip: "rect(0,0,0,0)", whiteSpace: "nowrap", borderWidth: 0,
};

const SC = { critical: "#ef4444", warning: "#f59e0b", good: "#22c55e", excellent: "#6366f1" };
const SL = { critical: "Critical", warning: "Needs Work", good: "Good", excellent: "Excellent" };

// ─────────────────────────────────────────────
// SPIN KEYFRAME INJECTION (Fix #3)
// ─────────────────────────────────────────────
const SPIN_STYLE = `@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }`;

function SpinStyle() {
  return <style>{SPIN_STYLE}</style>;
}

// ─────────────────────────────────────────────
// STORAGE HELPERS
// ─────────────────────────────────────────────
const saveProgress = (data) => { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(data)); } catch {} };
const loadProgress = () => { try { return JSON.parse(localStorage.getItem(STORAGE_KEY)); } catch { return null; } };
const clearProgress = () => {
  try { localStorage.removeItem(STORAGE_KEY); localStorage.removeItem(SCORES_KEY); } catch {}
};
const persistScores = (computed) => { try { localStorage.setItem(SCORES_KEY, JSON.stringify(computed)); } catch {} };
const loadLastScores = () => { try { return JSON.parse(localStorage.getItem(SCORES_KEY)); } catch { return null; } };

const migrateStorage = () => {
  const oldKeys = ["gbp_self_assessment_v2", "gbp_last_scores", "gbp_self_assessment"];
  oldKeys.forEach(key => { if (localStorage.getItem(key) !== null) localStorage.removeItem(key); });
};

// ─────────────────────────────────────────────
// UTILITIES
// ─────────────────────────────────────────────
const safeJsonParse = (text) => {
  if (!text || typeof text !== "string") return null;
  try { return JSON.parse(text); } catch {}
  let cleaned = text.replace(/```json\s*/gi, "").replace(/```\s*/g, "").trim();
  try { return JSON.parse(cleaned); } catch {}
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (match) try { return JSON.parse(match[0]); } catch {}
  return null;
};

const validateInsights = (obj) => {
  if (!obj || typeof obj !== "object") return false;
  if (!obj.sections || typeof obj.sections !== "object") return false;
  if (!Array.isArray(obj.topPriorities) || !Array.isArray(obj.quickWins) || !Array.isArray(obj.strengths)) return false;
  if (typeof obj.estimatedImpact !== "string") return false;
  for (const section of Object.values(obj.sections)) {
    if (!section || !Array.isArray(section.findings) || !Array.isArray(section.recommendations)) return false;
  }
  return true;
};

const fetchWithTimeoutAndRetry = async (url, options, timeoutMs = AI_TIMEOUT_MS, maxRetries = 2) => {
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(new Error("AI request timeout")), timeoutMs);

    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      clearTimeout(timeoutId);
      if (res.ok) return await res.text();

      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        throw new Error(`HTTP ${res.status} - non-retryable`);
      }
      throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      clearTimeout(timeoutId);
      lastErr = err;
      if (attempt < maxRetries) {
        await new Promise(r => setTimeout(r, Math.pow(2, attempt) * 1000 + 200));
      } else {
        throw lastErr;
      }
    }
  }
  throw lastErr;
};

// ─────────────────────────────────────────────
// DETERMINISTIC SCORING
// ─────────────────────────────────────────────
function computeScores(a) {
  let basic = 0;
  basic += a.businessName ? 10 : 0;
  basic += a.address ? 10 : 0;
  basic += a.phone ? 10 : 0;
  basic += a.website ? 10 : 0;
  basic += ({ "No description": 0, "Under 100 chars": 8, "100–500 chars": 16, "500–750 chars": 20, "Over 750 chars": 20 })[a.descriptionLength] ?? 0;
  basic += ({ "Yes, naturally integrated": 15, "A few keywords": 9, "No keywords": 0, "Not sure": 3 })[a.descriptionKeywords] ?? 0;
  basic += ({ "Fully consistent": 25, "Minor differences": 14, "Significant differences": 4, "Haven't checked": 0 })[a.nap] ?? 0;

  let categories = 0;
  categories += a.primaryCategory ? 25 : 0;
  categories += ({ "None": 0, "1–2": 15, "3–5": 25, "6–9": 22, "10+": 15 })[a.additionalCategories] ?? 0;
  categories += ({ "Perfect match": 30, "Mostly relevant": 20, "Some mismatches": 8, "Haven't optimized": 0 })[a.categoryRelevance] ?? 0;
  categories += ({ "Yes, fully": 20, "Partially": 10, "No": 0, "Not sure": 2 })[a.attributes] ?? 0;

  let hours = 0;
  hours += ({ "Yes": 50, "Partially": 28, "No": 5, "Never set": 0 })[a.hoursAccurate] ?? 0;
  hours += ({ "Always": 35, "Sometimes": 20, "Rarely": 8, "Never": 0 })[a.holidayHours] ?? 0;
  hours += ({ "Yes": 15, "No, but would use it": 8, "Not applicable": 15, "Didn't know this exists": 0 })[a.temporaryClosure] ?? 0;

  let photos = 0;
  photos += ({ "0–5": 5, "6–15": 18, "16–30": 30, "31–50": 38, "50+": 45 })[a.photoCount] ?? 0;
  const photoTypeCount = (a.photoTypes || "").split(",").filter(t => t.trim() && t.trim() !== "None").length;
  photos += Math.min(photoTypeCount * 4, 20);
  photos += ({ "Professional quality": 22, "Good but not professional": 14, "Mixed quality": 7, "Low quality": 2, "Mostly auto-added by Google": 0 })[a.photoQuality] ?? 0;
  photos += ({ "Last 3 months": 13, "3–12 months ago": 8, "1–2 years ago": 3, "Over 2 years ago": 0, "Not sure": 1 })[a.photoRecency] ?? 0;
  photos += ({ "Yes": 2, "No": 0, "Not sure what that means": 0 })[a.geoTagged] ?? 0;
  photos = Math.min(photos, 100);

  let reviews = 0;
  reviews += ({ "0–5": 0, "6–20": 8, "21–50": 14, "51–100": 20, "100–200": 26, "200+": 30 })[a.totalReviews] ?? 0;
  reviews += ({ "Under 3.0": 0, "3.0–3.4": 5, "3.5–3.9": 10, "4.0–4.4": 16, "4.5–4.9": 22, "5.0": 18 })[a.averageRating] ?? 0;
  reviews += ({ "Daily": 22, "Weekly": 18, "Monthly": 10, "Rarely (a few per year)": 4, "Almost never": 0 })[a.reviewVelocity] ?? 0;
  reviews += ({ "100%": 20, "75–99%": 16, "50–74%": 9, "Under 50%": 3, "Never respond": 0 })[a.responseRate] ?? 0;
  reviews += ({ "Always respond professionally": 12, "Sometimes respond": 6, "Ignore them": 0, "Report/flag them only": 2, "Haven't received any negative ones": 8 })[a.negativeHandling] ?? 0;
  reviews += ({ "Yes, automated": 20, "Yes, manual asks": 15, "Ad hoc": 7, "No strategy": 0, "Actively discouraged by policies": 5 })[a.reviewGeneration] ?? 0;
  reviews = Math.min(reviews, 100);

  let posts = 0;
  posts += ({ "Weekly or more": 38, "Bi-weekly": 26, "Monthly": 14, "Rarely": 5, "Never / didn't know I could": 0 })[a.postsFrequency] ?? 0;
  const postTypeCount = (a.postsTypes || "").split(",").filter(t => t.trim() && t.trim() !== "None").length;
  posts += Math.min(postTypeCount * 5, 20);
  posts += ({ "Yes, proactively": 12, "Only when notified": 6, "Rarely": 2, "No": 0 })[a.qaAnswered] ?? 0;
  posts += ({ "Yes": 5, "No": 0, "Didn't know I could do this": 0 })[a.qaSeedQuestions] ?? 0;
  posts += ({ "Yes, and I respond quickly": 20, "Enabled but slow response": 10, "No, turned off": 0, "Not sure": 2 })[a.messagingEnabled] ?? 0;
  posts = Math.min(posts, 100);

  let services = 0;
  services += ({ "Yes, fully built out": 35, "Partially done": 18, "No": 0 })[a.servicesMenu] ?? 0;
  services += ({ "Yes": 15, "No but should": 0, "Not applicable": 15 })[a.productsAdded] ?? 0;
  services += ({ "Yes, integrated with booking tool": 25, "Link only, no integration": 14, "No": 0, "Not applicable": 20 })[a.bookingEnabled] ?? 0;
  services += ({ "Weekly": 15, "Monthly": 10, "Occasionally": 5, "Never": 0, "Didn't know this exists": 0 })[a.competitorInsights] ?? 0;
  services += ({ "Yes, actively": 10, "Tried it briefly": 5, "No but interested": 3, "No and not interested": 3, "Not available in my area": 5 })[a.localPosts] ?? 0;
  services = Math.min(services, 100);

  let freshnessBonus = 0;
  if (a.photoRecency === "Last 3 months") freshnessBonus += 3;
  if (a.postsFrequency === "Weekly or more") freshnessBonus += 3;
  if (a.reviewVelocity === "Daily" || a.reviewVelocity === "Weekly") freshnessBonus += 4;
  freshnessBonus = Math.min(freshnessBonus, 8);

  const overall = Math.min(100, Math.round(
    basic * 0.15 + categories * 0.15 + hours * 0.10 + photos * 0.15 +
    reviews * 0.25 + posts * 0.10 + services * 0.10
  ) + freshnessBonus);

  const toSection = (score) => ({
    score,
    status: score >= 80 ? "excellent" : score >= 60 ? "good" : score >= 40 ? "warning" : "critical"
  });

  return {
    overall,
    freshnessBonus,
    sections: {
      "Basic Information": toSection(basic),
      "Categories & Attributes": toSection(categories),
      "Business Hours": toSection(hours),
      "Photos & Visual Content": toSection(photos),
      "Reviews & Reputation": toSection(reviews),
      "Posts & Engagement": toSection(posts),
      "Services & Conversions": toSection(services),
    }
  };
}

// ─────────────────────────────────────────────
// SURVEY DATA
// ─────────────────────────────────────────────
const STEPS = [
  { id: "basic",      label: "Basic Info",  icon: "🏢" },
  { id: "categories", label: "Categories",  icon: "🏷️" },
  { id: "hours",      label: "Hours",       icon: "🕐" },
  { id: "photos",     label: "Photos",      icon: "📸" },
  { id: "reviews",    label: "Reviews",     icon: "⭐" },
  { id: "posts",      label: "Posts & Q&A", icon: "📝" },
  { id: "services",   label: "Services",    icon: "🛠️" },
];

const QUESTIONS = {
  basic: [
    { id: "businessName",        label: "Business name as it appears on your GBP",                       type: "text",   placeholder: "e.g. Joe's Plumbing & Heating", minLen: 2 },
    { id: "address",             label: "Full address on your GBP",                                       type: "text",   placeholder: "123 Main St, City, State, ZIP", minLen: 5 },
    { id: "phone",               label: "Phone number on your GBP",                                       type: "text",   placeholder: "+1 (555) 000-0000", minLen: 7 },
    { id: "website",             label: "Website URL on your GBP",                                        type: "text",   placeholder: "https://yoursite.com", minLen: 4 },
    { id: "descriptionLength",   label: "How long is your GBP business description?",                     type: "select", options: ["No description","Under 100 chars","100–500 chars","500–750 chars","Over 750 chars"] },
    { id: "descriptionKeywords", label: "Does your description include your main service keywords?",      type: "select", options: ["Yes, naturally integrated","A few keywords","No keywords","Not sure"] },
    { id: "nap",                 label: "Is your Name, Address & Phone consistent across all directories?", type: "select", options: ["Fully consistent","Minor differences","Significant differences","Haven't checked"] },
  ],
  categories: [
    { id: "primaryCategory",     label: "What is your primary GBP category?",                             type: "text",   placeholder: "e.g. Plumber, Italian Restaurant, Law Firm", minLen: 2 },
    { id: "additionalCategories",label: "How many additional categories have you added?",                  type: "select", options: ["None","1–2","3–5","6–9","10+"] },
    { id: "categoryRelevance",   label: "How well do your categories match your actual services?",         type: "select", options: ["Perfect match","Mostly relevant","Some mismatches","Haven't optimized"] },
    { id: "attributes",          label: "Have you filled out business attributes (accessibility, Wi-Fi, etc)?", type: "select", options: ["Yes, fully","Partially","No","Not sure"] },
  ],
  hours: [
    { id: "hoursAccurate",    label: "Are your regular hours accurate and up to date?",                    type: "select", options: ["Yes","Partially","No","Never set"] },
    { id: "holidayHours",     label: "Do you update special/holiday hours in advance?",                    type: "select", options: ["Always","Sometimes","Rarely","Never"] },
    { id: "temporaryClosure", label: "Have you used GBP's temporary closure or special hours feature?",   type: "select", options: ["Yes","No, but would use it","Not applicable","Didn't know this exists"] },
  ],
  photos: [
    { id: "photoCount",   label: "Approx. how many photos are on your profile?",                           type: "select", options: ["0–5","6–15","16–30","31–50","50+"] },
    { id: "photoTypes",   label: "Which photo types do you have? (select all)",                            type: "multi",  options: ["Logo","Cover photo","Interior","Exterior","Team/Staff","Products","Work/Portfolio","Menu"] },
    { id: "photoQuality", label: "How would you rate your photos' quality?",                               type: "select", options: ["Professional quality","Good but not professional","Mixed quality","Low quality","Mostly auto-added by Google"] },
    { id: "photoRecency", label: "When were most of your photos last updated?",                            type: "select", options: ["Last 3 months","3–12 months ago","1–2 years ago","Over 2 years ago","Not sure"] },
    { id: "geoTagged",    label: "Are your photos geotagged before uploading?",                            type: "select", options: ["Yes","No","Not sure what that means"], note: "Minimal ranking impact in 2026 — recency & quality matter more" },
  ],
  reviews: [
    { id: "totalReviews",     label: "How many total Google reviews do you have?",                         type: "select", options: ["0–5","6–20","21–50","51–100","100–200","200+"] },
    { id: "averageRating",    label: "What is your current average star rating?",                          type: "select", options: ["Under 3.0","3.0–3.4","3.5–3.9","4.0–4.4","4.5–4.9","5.0"] },
    { id: "reviewVelocity",   label: "How frequently do you receive new reviews?",                         type: "select", options: ["Daily","Weekly","Monthly","Rarely (a few per year)","Almost never"], note: "Freshness of reviews matters more than total volume" },
    { id: "responseRate",     label: "What % of reviews do you respond to?",                               type: "select", options: ["100%","75–99%","50–74%","Under 50%","Never respond"] },
    { id: "negativeHandling", label: "How do you handle negative reviews?",                                type: "select", options: ["Always respond professionally","Sometimes respond","Ignore them","Report/flag them only","Haven't received any negative ones"] },
    { id: "reviewGeneration", label: "Do you have an active strategy to generate reviews?",                type: "select", options: ["Yes, automated","Yes, manual asks","Ad hoc","No strategy","Actively discouraged by policies"] },
  ],
  posts: [
    { id: "postsFrequency",  label: "How often do you publish GBP posts?",                                type: "select", options: ["Weekly or more","Bi-weekly","Monthly","Rarely","Never / didn't know I could"] },
    { id: "postsTypes",      label: "Which post types do you use? (select all)",                           type: "multi",  options: ["What's New","Offers/Promotions","Events","Products","COVID updates","None"] },
    { id: "qaAnswered",      label: "Do you monitor and answer Q&A on your profile?",                      type: "select", options: ["Yes, proactively","Only when notified","Rarely","No"], note: "⚠ Q&A feature deprecated/de-emphasized by Google in 2026" },
    { id: "qaSeedQuestions", label: "Have you seeded your Q&A with common customer questions?",            type: "select", options: ["Yes","No","Didn't know I could do this"], note: "⚠ Legacy feature — limited visibility" },
    { id: "messagingEnabled",label: "Is GBP messaging (chat) enabled on your profile?",                   type: "select", options: ["Yes, and I respond quickly","Enabled but slow response","No, turned off","Not sure"] },
  ],
  services: [
    { id: "servicesMenu",       label: "Have you added your services / service menu to GBP?",             type: "select", options: ["Yes, fully built out","Partially done","No"] },
    { id: "productsAdded",      label: "If applicable, have you added products to your listing?",         type: "select", options: ["Yes","No but should","Not applicable"] },
    { id: "bookingEnabled",     label: "Do you have a booking/appointment link set up on GBP?",           type: "select", options: ["Yes, integrated with booking tool","Link only, no integration","No","Not applicable"] },
    { id: "competitorInsights", label: "Do you regularly review GBP Insights (views, clicks, etc)?",      type: "select", options: ["Weekly","Monthly","Occasionally","Never","Didn't know this exists"] },
    { id: "localPosts",         label: "Have you ever run a Local Services Ad through GBP?",              type: "select", options: ["Yes, actively","Tried it briefly","No but interested","No and not interested","Not available in my area"] },
  ],
};

// ─────────────────────────────────────────────
// UI COMPONENTS
// ─────────────────────────────────────────────
function ScoreRing({ score, size = 120 }) {
  const r = (size / 2) - 10;
  const circ = 2 * Math.PI * r;
  const fill = (score / 100) * circ;
  const color = score >= 80 ? "#22c55e" : score >= 60 ? "#f59e0b" : score >= 40 ? "#f97316" : "#ef4444";
  const grade = score >= 80 ? "A" : score >= 60 ? "B" : score >= 40 ? "C" : "D";

  return (
    <div role="img" aria-label={`Score ${score} out of 100, grade ${grade}`} style={{ position: "relative", width: size, height: size }}>
      <svg width={size} height={size} style={{ transform: "rotate(-90deg)" }} aria-hidden="true">
        <circle cx={size/2} cy={size/2} r={r} fill="none" stroke="#1e293b" strokeWidth="10" />
        <circle cx={size/2} cy={size/2} r={r} fill="none" stroke={color} strokeWidth="10"
          strokeDasharray={`${fill} ${circ}`} strokeLinecap="round" style={{ transition: "stroke-dasharray 1.2s cubic-bezier(.4,0,.2,1)" }} />
      </svg>
      <div style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center" }}>
        <span style={{ fontSize: size * 0.28, fontWeight: 800, color, fontFamily: "'Space Mono', monospace", lineHeight: 1 }}>{grade}</span>
        <span style={{ fontSize: size * 0.14, color: "#94a3b8", fontFamily: "'Space Mono', monospace" }}>{score}/100</span>
      </div>
    </div>
  );
}

function Bubble({ role, content, typing }) {
  return (
    <div style={{ display: "flex", justifyContent: role === "user" ? "flex-end" : "flex-start", marginBottom: 12 }}>
      {role === "assistant" && <div aria-hidden="true" style={{ width: 28, height: 28, borderRadius: "50%", background: "linear-gradient(135deg,#6366f1,#8b5cf6)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 14, flexShrink: 0, marginRight: 8, marginTop: 2 }}>✦</div>}
      <div role={role === "user" ? "log" : "status"} style={{ maxWidth: "80%", padding: "10px 14px", borderRadius: role === "user" ? "18px 18px 4px 18px" : "18px 18px 18px 4px", background: role === "user" ? "linear-gradient(135deg,#6366f1,#8b5cf6)" : "#1e293b", color: "#e2e8f0", fontSize: 13.5, lineHeight: 1.6, whiteSpace: "pre-wrap", boxShadow: "0 2px 8px rgba(0,0,0,.3)" }}>
        {typing ? <span style={{ opacity: 0.6 }} aria-label="AI is typing">▋</span> : content}
      </div>
    </div>
  );
}

function RadioGroup({ id, options, value, onChange, color }) {
  return (
    <div role="radiogroup" aria-label={id} style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
      {options.map(opt => {
        const active = value === opt;
        return (
          <label key={opt} style={{ display: "inline-block", cursor: "pointer" }}>
            <input type="radio" name={id} value={opt} checked={active} onChange={() => onChange(opt)} style={SR_ONLY} />
            <span style={{ display: "inline-block", padding: "8px 13px", borderRadius: 8, border: "1px solid", fontSize: 13, borderColor: active ? color : "#1e293b", background: active ? `${color}20` : "transparent", color: active ? color : "#64748b", transition: "border-color .15s, background .15s, color .15s" }}>{opt}</span>
          </label>
        );
      })}
    </div>
  );
}

function CheckboxGroup({ id, options, selected, onToggle }) {
  return (
    <div role="group" aria-label={id} style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
      {options.map(opt => {
        const active = selected.includes(opt);
        return (
          <label key={opt} style={{ display: "inline-block", cursor: "pointer" }}>
            <input type="checkbox" checked={active} onChange={() => onToggle(opt)} style={SR_ONLY} />
            <span style={{ display: "inline-block", padding: "8px 13px", borderRadius: 8, border: "1px solid", fontSize: 13, borderColor: active ? "#22c55e" : "#1e293b", background: active ? "#22c55e20" : "transparent", color: active ? "#4ade80" : "#64748b", transition: "border-color .15s, background .15s, color .15s" }}>{active ? "✓ " : ""}{opt}</span>
          </label>
        );
      })}
    </div>
  );
}

// ─────────────────────────────────────────────
// MAIN APP
// ─────────────────────────────────────────────
export default function GBPAssessment() {
  useEffect(() => { migrateStorage(); }, []);

  // Fix #5: load once into stable refs, don't call loadProgress() multiple times
  const [initData] = useState(() => loadProgress());
  const [lastScores] = useState(() => loadLastScores());

  const [phase, setPhase] = useState(() => lastScores ? "results" : (initData?.phase === "audit" ? "audit" : "intro"));
  const [step, setStep] = useState(() => initData?.step ?? 0);

  // Fix #6: if landing on results from lastScores, don't seed ans/multi from a partial audit session
  const [ans, setAns] = useState(() => lastScores ? {} : (initData?.ans ?? {}));
  const [multi, setMulti] = useState(() => lastScores ? {} : (initData?.multi ?? {}));

  const [scores, setScores] = useState(() => lastScores);
  const [insights, setInsights] = useState(null);
  const [rawAnswers, setRawAnswers] = useState(null);

  const [msgs, setMsgs] = useState([]);
  const [input, setInput] = useState("");
  const [aiLoading, setAiLoading] = useState(false);
  const [isAuditing, setIsAuditing] = useState(false);

  const [expanded, setExpanded] = useState({});
  const [textErrors, setTextErrors] = useState({});

  const endRef = useRef(null);

  useEffect(() => {
    if (phase === "audit") saveProgress({ phase, step, ans, multi });
  }, [phase, step, ans, multi]);

  // Fix #3: auto-scroll chat on new messages
  useEffect(() => {
    if (phase === "chat") {
      endRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [msgs, phase]);

  const stepKey = STEPS[step]?.id;
  const qs = QUESTIONS[stepKey] || [];

  const pick = (id, val) => {
    setAns(p => ({ ...p, [id]: val }));
    if (val?.trim()) setTextErrors(p => { const n = { ...p }; delete n[id]; return n; });
  };

  const toggle = (id, opt) => {
    setMulti(p => {
      const cur = p[id] || [];
      return { ...p, [id]: cur.includes(opt) ? cur.filter(o => o !== opt) : [...cur, opt] };
    });
  };

  const stepDone = () => qs.every(q => {
    if (q.type === "multi") return (multi[q.id] || []).length > 0;
    if (q.type === "text") return (ans[q.id] || "").trim().length >= (q.minLen || 1);
    return !!ans[q.id];
  });

  const validateTextFields = () => {
    const errors = {};
    qs.forEach(q => {
      if (q.type === "text") {
        const v = (ans[q.id] || "").trim();
        if (v && v.length < (q.minLen || 1)) errors[q.id] = `At least ${q.minLen || 1} characters required`;
      }
    });
    setTextErrors(errors);
    return Object.keys(errors).length === 0;
  };

  const payload = useCallback(() => {
    const all = { ...ans };
    Object.entries(multi).forEach(([k, v]) => { all[k] = v.join(", "); });
    return all;
  }, [ans, multi]);

  const handleNext = () => {
    if (validateTextFields()) {
      setStep(s => s + 1);
    }
  };

  const goToSummary = () => {
    if (validateTextFields()) {
      setPhase("summary");
    }
  };

  const confirmRestart = () => {
    // Fix #7: use state values, not a second loadProgress() call
    const hasProgress = Object.keys(ans).length > 0 || Object.keys(multi).length > 0;
    if (hasProgress && !window.confirm("You have unsaved progress. Clear everything and start over?")) return;
    clearProgress();
    setPhase("intro"); setStep(0); setAns({}); setMulti({});
    setScores(null); setInsights(null); setRawAnswers(null); setMsgs([]);
    setInput(""); setExpanded({}); setTextErrors({});
  };

  const runAudit = async () => {
    if (isAuditing) return;
    setIsAuditing(true);
    setPhase("loading");

    try {
      const data = payload();
      const computed = computeScores(data);

      setScores(computed);
      setRawAnswers(data);
      persistScores(computed);

      const secLines = Object.entries(computed.sections)
        .map(([n, s]) => `${n}: ${s.score}/100 (${s.status})`).join("\n");

      const sys = `You are a GBP SEO consultant specializing in 2026 local search signals. Pre-computed scores are final — do NOT change them. Return ONLY a raw JSON object with this exact shape:
{
  "sections": {
    "<section name>": { "findings": ["..."], "recommendations": ["..."] }
  },
  "topPriorities": ["..."],
  "quickWins": ["..."],
  "strengths": ["..."],
  "estimatedImpact": "..."
}
No markdown, no backticks, no preamble. Section names must exactly match: Basic Information, Categories & Attributes, Business Hours, Photos & Visual Content, Reviews & Reputation, Posts & Engagement, Services & Conversions.`;

      const usr = `DETERMINISTIC SCORES (do not alter):\n${secLines}\nOverall: ${computed.overall}/100\n\nRAW ANSWERS:\n${Object.entries(data).map(([k,v]) => `${k}: ${v}`).join("\n")}`;

      const txt = await fetchWithTimeoutAndRetry(AI_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ system: sys, messages: [{ role: "user", content: usr }] })
      });

      const parsed = safeJsonParse(txt);
      if (validateInsights(parsed)) setInsights(parsed);

      setMsgs([{
        role: "assistant",
        content: `Self-assessment complete. Overall score: **${computed.overall}/100**${computed.freshnessBonus ? ` (+${computed.freshnessBonus} freshness bonus)` : ""}\n\nAsk me anything about your results.`
      }]);
    } catch (err) {
      console.warn("AI insights failed:", err.message);
      setInsights(null);
      setMsgs([{
        role: "assistant",
        content: `Scores computed. AI insights unavailable. Your scores are accurate.`
      }]);
    } finally {
      setIsAuditing(false);
      setPhase("results");
    }
  };

  // Fix #4: include rawAnswers and insights in dep array so prompt rebuilds when they change
  const chatSystemPrompt = useMemo(() => {
    if (!scores) return "";
    const secLines = Object.entries(scores.sections)
      .map(([n, s]) => `${n}: ${s.score}/100 (${s.status})`).join("\n");
    const answersBlock = rawAnswers
      ? `\n\nRAW ANSWERS:\n${Object.entries(rawAnswers).map(([k,v]) => `${k}: ${v}`).join("\n")}`
      : "";
    const insightsBlock = insights
      ? `\n\nPRE-GENERATED INSIGHTS:\n${JSON.stringify(insights, null, 2)}`
      : "";
    return `You are a GBP SEO expert advising on self-assessment results.\n\nSCORES:\n${secLines}\nOverall: ${scores.overall}/100${answersBlock}${insightsBlock}\n\nReference specific scores and answers when giving advice.`;
  }, [scores, rawAnswers, insights]); // Fix #4: all three deps now used

  const sendChat = async (msg) => {
    if (!msg?.trim() || !scores || aiLoading) return;

    const userMsg = { role: "user", content: msg };
    setMsgs(prev => {
      const next = [...prev, userMsg];
      // Fix: keep the oldest assistant context message when trimming
      return next.length > MAX_CHAT_MESSAGES ? [next[0], ...next.slice(-(MAX_CHAT_MESSAGES - 1))] : next;
    });

    setInput("");
    setAiLoading(true);

    try {
      const reply = await fetchWithTimeoutAndRetry(AI_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          system: chatSystemPrompt,
          messages: msgs.slice(-12).concat(userMsg).map(m => ({ role: m.role, content: m.content }))
        })
      });

      setMsgs(prev => {
        const next = [...prev, { role: "assistant", content: reply }];
        return next.length > MAX_CHAT_MESSAGES ? [next[0], ...next.slice(-(MAX_CHAT_MESSAGES - 1))] : next;
      });
    } catch (err) {
      setMsgs(prev => {
        const next = [...prev, { role: "assistant", content: `Request failed (${err.message || "timeout"}).` }];
        return next.length > MAX_CHAT_MESSAGES ? [next[0], ...next.slice(-(MAX_CHAT_MESSAGES - 1))] : next;
      });
    } finally {
      setAiLoading(false);
    }
  };

  // ─────────────────────────────────────────────
  // INTRO PHASE
  // ─────────────────────────────────────────────
  if (phase === "intro") {
    // Fix #5: use already-loaded initData from state, not a fresh loadProgress() call
    const hasSaved = !!initData || !!lastScores;
    return (
      <div style={{ minHeight:"100vh", background:"#0a0f1e", display:"flex", alignItems:"center", justifyContent:"center", padding:24, fontFamily:"'DM Sans',sans-serif" }}>
        <SpinStyle />
        <link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&family=Space+Mono:wght@400;700&display=swap" rel="stylesheet"/>
        <div style={{ maxWidth:540, width:"100%", textAlign:"center" }}>
          <div style={{ display:"inline-flex", alignItems:"center", gap:8, background:"#1e293b", border:"1px solid #334155", borderRadius:100, padding:"6px 16px", marginBottom:28, fontSize:13, color:"#94a3b8" }}>
            <span style={{ width:6, height:6, borderRadius:"50%", background:"#22c55e", boxShadow:"0 0 8px #22c55e" }}/> Self-Assessment Tool
          </div>
          <h1 style={{ fontSize:38, fontWeight:800, color:"#f1f5f9", margin:"0 0 8px", lineHeight:1.1, letterSpacing:"-1px" }}>
            GBP Self-Assessment<br/>
            <span style={{ background:"linear-gradient(90deg,#6366f1,#8b5cf6,#a855f7)", WebkitBackgroundClip:"text", WebkitTextFillColor:"transparent" }}>Score Your Profile</span>
          </h1>
          <p style={{ color:"#64748b", fontSize:15, margin:"14px 0 12px", lineHeight:1.6 }}>
            30 questions • Fixed rubric • Powered by gpt-4o-mini
          </p>
          <div style={{ background:"#1a1400", border:"1px solid #f59e0b44", borderRadius:12, padding:"12px 16px", marginBottom:24, textAlign:"left" }}>
            <p style={{ color:"#fbbf24", fontSize:12.5, margin:0, lineHeight:1.5 }}>
              ⚠️ <strong>Self-Assessment:</strong> Scores reflect your answers — not a live crawl. Always verify in Google Business Profile.
            </p>
          </div>
          <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr 1fr", gap:10, marginBottom:32 }}>
            {[["30","Questions"],["Fixed","Rubric"],["gpt-4o-mini","AI"]].map(([v,l]) => (
              <div key={l} style={{ background:"#111827", border:"1px solid #1e293b", borderRadius:12, padding:"14px 8px" }}>
                <div style={{ fontSize:20, fontWeight:800, color:"#6366f1", fontFamily:"'Space Mono',monospace" }}>{v}</div>
                <div style={{ fontSize:12, color:"#64748b", marginTop:4 }}>{l}</div>
              </div>
            ))}
          </div>
          <button onClick={() => { clearProgress(); setAns({}); setMulti({}); setStep(0); setPhase("audit"); }} style={{ width:"100%", padding:"16px", background:"linear-gradient(135deg,#6366f1,#8b5cf6)", border:"none", borderRadius:14, color:"#fff", fontSize:16, fontWeight:700, cursor:"pointer", boxShadow:"0 8px 32px rgba(99,102,241,.4)" }}>
            Start Self-Assessment →
          </button>
          {hasSaved && (
            <button onClick={() => {
              // Fix #5: use already-loaded initData from state
              if (initData) { setAns(initData.ans||{}); setMulti(initData.multi||{}); setStep(initData.step||0); setPhase("audit"); }
              else if (lastScores) setPhase("results");
            }} style={{ width:"100%", padding:"14px", marginTop:10, background:"transparent", border:"1px solid #334155", borderRadius:14, color:"#94a3b8", fontSize:14, fontWeight:600, cursor:"pointer" }}>
              ↺ Resume Previous Assessment
            </button>
          )}
          <p style={{ color:"#334155", fontSize:12, marginTop:14 }}>Free · No sign-up · ~5 minutes · Auto-saves</p>
        </div>
      </div>
    );
  }

  // ─────────────────────────────────────────────
  // LOADING PHASE
  // ─────────────────────────────────────────────
  if (phase === "loading") {
    return (
      <div style={{ minHeight:"100vh", background:"#0a0f1e", display:"flex", flexDirection:"column", alignItems:"center", justifyContent:"center", fontFamily:"'DM Sans',sans-serif" }}>
        <SpinStyle />
        <div style={{ textAlign:"center" }}>
          {/* Fix #3: keyframe now defined via SpinStyle above */}
          <div style={{ fontSize:48, marginBottom:20, animation:"spin 2s linear infinite", display:"inline-block", color:"#6366f1" }}>✦</div>
          <h2 style={{ color:"#f1f5f9", fontSize:22, fontWeight:700, margin:"0 0 8px" }}>Computing your scores…</h2>
          <p style={{ color:"#64748b", fontSize:14 }}>Fixed rubric • gpt-4o-mini generating insights</p>
        </div>
      </div>
    );
  }

  // ─────────────────────────────────────────────
  // SUMMARY PHASE
  // ─────────────────────────────────────────────
  if (phase === "summary") {
    const data = payload();
    return (
      <div style={{ minHeight:"100vh", background:"#0a0f1e", fontFamily:"'DM Sans',sans-serif", display:"flex", flexDirection:"column" }}>
        <SpinStyle />
        <div style={{ padding:"14px 20px", borderBottom:"1px solid #111827", display:"flex", alignItems:"center", gap:14 }}>
          <span style={{ color:"#6366f1", fontWeight:700, fontSize:13, fontFamily:"'Space Mono',monospace" }}>GBP Self-Assessment</span>
          <div style={{ flex:1, height:4, background:"#1e293b", borderRadius:4, overflow:"hidden" }}>
            <div style={{ width:"100%", height:"100%", background:"linear-gradient(90deg,#6366f1,#8b5cf6)" }}/>
          </div>
          <span style={{ color:"#475569", fontSize:12, fontFamily:"'Space Mono',monospace" }}>Review</span>
        </div>
        <div style={{ flex:1, overflowY:"auto", padding:"24px 20px", maxWidth:660, width:"100%", margin:"0 auto" }}>
          <h2 style={{ color:"#f1f5f9", fontSize:22, fontWeight:800, margin:"0 0 4px" }}>📋 Review Your Answers</h2>
          <p style={{ color:"#475569", fontSize:13, margin:"0 0 24px" }}>Make sure everything looks right before getting your score.</p>
          {STEPS.map((s, si) => {
            const sectionQs = QUESTIONS[s.id] || [];
            return (
              <div key={s.id} style={{ marginBottom:20 }}>
                <div style={{ display:"flex", alignItems:"center", gap:8, marginBottom:10 }}>
                  <span style={{ fontSize:16 }}>{s.icon}</span>
                  <h3 style={{ color:"#cbd5e1", fontSize:15, fontWeight:700, margin:0 }}>{s.label}</h3>
                  <button onClick={() => { setStep(si); setPhase("audit"); }} style={{ marginLeft:"auto", padding:"3px 10px", background:"transparent", border:"1px solid #334155", borderRadius:6, color:"#64748b", fontSize:11, cursor:"pointer" }}>Edit</button>
                </div>
                <div style={{ background:"#111827", border:"1px solid #1e293b", borderRadius:12, padding:"14px 16px", display:"flex", flexDirection:"column", gap:8 }}>
                  {sectionQs.map(q => {
                    const val = data[q.id];
                    const isMissing = !val || (typeof val === "string" && val.trim() === "") || val === "None";
                    return (
                      <div key={q.id} style={{ display:"flex", justifyContent:"space-between", alignItems:"baseline", gap:12 }}>
                        <span style={{ color:"#64748b", fontSize:12.5, flex:1, lineHeight:1.4 }}>{q.label}</span>
                        <span style={{ color: isMissing ? "#ef4444" : "#e2e8f0", fontSize:12.5, fontWeight:600, textAlign:"right", fontFamily:"'Space Mono',monospace", flexShrink:0, maxWidth:"55%" }}>
                          {isMissing ? "— not answered —" : val}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
          <div style={{ display:"flex", gap:12, marginTop:24 }}>
            <button onClick={() => setPhase("audit")} style={{ flex:1, padding:14, background:"transparent", border:"1px solid #1e293b", borderRadius:12, color:"#64748b", fontSize:15, fontWeight:600, cursor:"pointer" }}>← Back to Edit</button>
            <button onClick={runAudit} disabled={isAuditing} style={{ flex:2, padding:14, background:"linear-gradient(135deg,#22c55e,#16a34a)", border:"none", borderRadius:12, color:"#fff", fontSize:15, fontWeight:700, cursor:isAuditing?"not-allowed":"pointer", opacity:isAuditing?0.6:1 }}>✦ Get My Score</button>
          </div>
        </div>
      </div>
    );
  }

  // ─────────────────────────────────────────────
  // AUDIT WIZARD PHASE
  // ─────────────────────────────────────────────
  if (phase === "audit") {
    const pct = Math.round(((step + 1) / STEPS.length) * 100);
    const done = stepDone();
    const hasErrors = Object.keys(textErrors).length > 0;

    return (
      <div style={{ minHeight:"100vh", background:"#0a0f1e", fontFamily:"'DM Sans',sans-serif", display:"flex", flexDirection:"column" }}>
        <SpinStyle />
        <div style={{ padding:"14px 20px", borderBottom:"1px solid #111827", display:"flex", alignItems:"center", gap:14 }}>
          <span style={{ color:"#6366f1", fontWeight:700, fontSize:13, fontFamily:"'Space Mono',monospace", flexShrink:0 }}>GBP Self-Assessment</span>
          <div style={{ flex:1, height:4, background:"#1e293b", borderRadius:4, overflow:"hidden" }}>
            <div style={{ width:`${pct}%`, height:"100%", background:"linear-gradient(90deg,#6366f1,#8b5cf6)", transition:"width .4s ease" }}/>
          </div>
          <span style={{ color:"#475569", fontSize:12, fontFamily:"'Space Mono',monospace", flexShrink:0 }}>{pct}%</span>
        </div>
        <div style={{ display:"flex", gap:6, padding:"12px 20px 0", overflowX:"auto" }} role="tablist" aria-label="Assessment sections">
          {STEPS.map((s,i) => (
            <button key={s.id} role="tab" aria-selected={i===step} onClick={() => i<=step && setStep(i)} style={{ flexShrink:0, padding:"5px 11px", borderRadius:8, border:"1px solid", fontSize:12, fontWeight:600, cursor:i<=step?"pointer":"default", borderColor:i===step?"#6366f1":i<step?"#22c55e44":"#1e293b", background:i===step?"#6366f120":"transparent", color:i===step?"#818cf8":i<step?"#22c55e":"#334155" }}>
              {s.icon} {s.label}
            </button>
          ))}
        </div>
        <div style={{ flex:1, overflowY:"auto", padding:24, maxWidth:660, width:"100%", margin:"0 auto" }}>
          <h2 style={{ color:"#f1f5f9", fontSize:20, fontWeight:800, margin:"0 0 4px" }}>{STEPS[step].icon} {STEPS[step].label}</h2>
          <p style={{ color:"#475569", fontSize:13, margin:"0 0 20px" }}>Step {step+1} of {STEPS.length}</p>
          <div style={{ display:"flex", flexDirection:"column", gap:16 }}>
            {qs.map(q => (
              <div key={q.id} style={{ background:"#111827", border: textErrors[q.id] ? "1px solid #ef444466" : "1px solid #1e293b", borderRadius:14, padding:18 }}>
                <label style={{ display:"block", color:"#cbd5e1", fontSize:14, fontWeight:600, marginBottom: q.note ? 4 : 10, lineHeight:1.4 }} htmlFor={`q-${q.id}`}>{q.label}</label>
                {q.note && <p style={{ color:"#475569", fontSize:11.5, margin:"0 0 8px", lineHeight:1.4, fontStyle:"italic" }}>{q.note}</p>}
                {q.type==="text" && (
                  <div>
                    <input id={`q-${q.id}`} type="text" value={ans[q.id]||""} onChange={e=>pick(q.id,e.target.value)} placeholder={q.placeholder} aria-invalid={!!textErrors[q.id]}
                      aria-describedby={textErrors[q.id] ? `err-${q.id}` : undefined}
                      style={{ width:"100%", background:"#0a0f1e", border:"1px solid #1e293b", borderRadius:8, padding:"10px 14px", color:"#e2e8f0", fontSize:14, outline:"none", boxSizing:"border-box" }}/>
                    {textErrors[q.id] && <p id={`err-${q.id}`} role="alert" style={{ color:"#ef4444", fontSize:11.5, margin:"6px 0 0" }}>{textErrors[q.id]}</p>}
                  </div>
                )}
                {q.type==="select" && <RadioGroup id={q.id} options={q.options} value={ans[q.id]} onChange={v=>pick(q.id,v)} color="#6366f1" />}
                {q.type==="multi" && <CheckboxGroup id={q.id} options={q.options} selected={multi[q.id]||[]} onToggle={opt=>toggle(q.id,opt)} />}
              </div>
            ))}
          </div>
          <div style={{ display:"flex", gap:12, marginTop:24 }}>
            {step>0 && <button onClick={()=>setStep(s=>s-1)} style={{ flex:1, padding:14, background:"transparent", border:"1px solid #1e293b", borderRadius:12, color:"#64748b", fontSize:15, fontWeight:600, cursor:"pointer" }}>← Back</button>}
            {step < STEPS.length-1
              ? <button onClick={handleNext} disabled={!done || hasErrors || isAuditing} style={{ flex:2, padding:14, background:done && !hasErrors?"linear-gradient(135deg,#6366f1,#8b5cf6)":"#1e293b", border:"none", borderRadius:12, color:done && !hasErrors?"#fff":"#334155", fontSize:15, fontWeight:700, cursor:done && !hasErrors?"pointer":"not-allowed", opacity:done && !hasErrors?1:0.5 }}>Next →</button>
              : <button onClick={goToSummary} disabled={!done || hasErrors || isAuditing} style={{ flex:2, padding:14, background:done && !hasErrors?"linear-gradient(135deg,#22c55e,#16a34a)":"#1e293b", border:"none", borderRadius:12, color:done && !hasErrors?"#fff":"#334155", fontSize:15, fontWeight:700, cursor:done && !hasErrors?"pointer":"not-allowed", opacity:done && !hasErrors?1:0.5 }}>📋 Review & Get Score</button>
            }
          </div>
        </div>
      </div>
    );
  }

  // ─────────────────────────────────────────────
  // RESULTS PHASE
  // ─────────────────────────────────────────────
  if (phase === "results" && scores) {
    const secs = Object.entries(scores.sections).map(([name,s]) => ({
      name, score: s.score, status: s.status,
      findings: insights?.sections?.[name]?.findings || [],
      recommendations: insights?.sections?.[name]?.recommendations || [],
    }));
    const lowest = [...secs].sort((a,b) => a.score - b.score)[0];
    const aiFailed = !insights;

    return (
      <div style={{ minHeight:"100vh", background:"#0a0f1e", fontFamily:"'DM Sans',sans-serif" }}>
        <SpinStyle />
        <div style={{ maxWidth:880, margin:"0 auto", padding:"20px" }}>
          <div style={{ background:"#1a1400", border:"1px solid #f59e0b44", borderRadius:12, padding:"10px 16px", marginBottom:14, display:"flex", gap:10 }}>
            <span style={{ flexShrink:0 }}>⚠️</span>
            <p style={{ color:"#fbbf24", fontSize:12.5, margin:0, lineHeight:1.5 }}><strong>Self-Assessment</strong> — Fixed rubric. Not a live crawl.</p>
          </div>
          <div style={{ background:"linear-gradient(135deg,#111827,#1e293b)", border:"1px solid #1e293b", borderRadius:20, padding:26, marginBottom:16, display:"flex", alignItems:"center", gap:24, flexWrap:"wrap" }}>
            <ScoreRing score={scores.overall} size={120}/>
            <div style={{ flex:1, minWidth:180 }}>
              <div style={{ color:"#475569", fontSize:11, marginBottom:4, textTransform:"uppercase", letterSpacing:"1px" }}>Self-Assessment Score</div>
              <h1 style={{ color:"#f1f5f9", fontSize:28, fontWeight:800, margin:"0 0 6px", letterSpacing:"-1px" }}>
                {scores.overall>=80?"Strong Profile":scores.overall>=60?"Room to Improve":scores.overall>=40?"Significant Gaps":"Critical Issues"}
              </h1>
              <p style={{ color:"#64748b", fontSize:13, margin:"0 0 6px", lineHeight:1.5 }}>
                {aiFailed ? `Biggest gap: ${lowest?.name} at ${lowest?.score}/100` : (insights?.estimatedImpact || `Biggest gap: ${lowest?.name} at ${lowest?.score}/100.`)}
              </p>
              {scores.freshnessBonus > 0 && <p style={{ color:"#22c55e", fontSize:11.5, margin:"0 0 10px" }}>⚡ +{scores.freshnessBonus} activity/freshness bonus</p>}
              <button onClick={() => setPhase("chat")} disabled={isAuditing} style={{ padding:"10px 18px", background:"linear-gradient(135deg,#6366f1,#8b5cf6)", border:"none", borderRadius:10, color:"#fff", fontSize:14, fontWeight:700, cursor:"pointer" }}>✦ Ask AI Expert</button>
            </div>
          </div>

          {!aiFailed && (
            <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:12, marginBottom:16 }}>
              <div style={{ background:"#111827", border:"1px solid #ef444430", borderRadius:14, padding:16 }}>
                <h3 style={{ color:"#ef4444", fontSize:11, fontWeight:700, margin:"0 0 12px", letterSpacing:"1px", textTransform:"uppercase" }}>🔥 Top Priorities</h3>
                {(insights?.topPriorities||[]).map((p,i) => (
                  <div key={i} style={{ display:"flex", gap:8, marginBottom:8 }}>
                    <span style={{ color:"#ef4444", fontWeight:800, fontSize:11, flexShrink:0, fontFamily:"'Space Mono',monospace" }}>0{i+1}</span>
                    <span style={{ color:"#cbd5e1", fontSize:13, lineHeight:1.5 }}>{p}</span>
                  </div>
                ))}
              </div>
              <div style={{ background:"#111827", border:"1px solid #22c55e30", borderRadius:14, padding:16 }}>
                <h3 style={{ color:"#22c55e", fontSize:11, fontWeight:700, margin:"0 0 12px", letterSpacing:"1px", textTransform:"uppercase" }}>⚡ Quick Wins</h3>
                {(insights?.quickWins||[]).map((w,i) => (
                  <div key={i} style={{ display:"flex", gap:8, marginBottom:8 }}>
                    <span style={{ color:"#22c55e", flexShrink:0 }}>✓</span>
                    <span style={{ color:"#cbd5e1", fontSize:13, lineHeight:1.5 }}>{w}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div style={{ background:"#111827", border:"1px solid #1e293b", borderRadius:16, padding:20, marginBottom:16 }}>
            <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:18 }}>
              <h3 style={{ color:"#f1f5f9", fontSize:15, fontWeight:700, margin:0 }}>Section Breakdown</h3>
              <span style={{ color:"#334155", fontSize:10, fontFamily:"'Space Mono',monospace" }}>FIXED RUBRIC</span>
            </div>
            {secs.map((s) => {
              const isExp = expanded[s.name];
              const showCount = isExp ? s.recommendations.length : 2;
              const hasMore = s.recommendations.length > 2;
              return (
                <div key={s.name} style={{ marginBottom:18 }}>
                  <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:5 }}>
                    <span style={{ color:"#cbd5e1", fontSize:14, fontWeight:600 }}>{s.name}</span>
                    <div style={{ display:"flex", alignItems:"center", gap:8 }}>
                      <span style={{ fontSize:11, padding:"2px 8px", borderRadius:6, background:`${SC[s.status]}20`, color:SC[s.status], fontWeight:700 }}>{SL[s.status]}</span>
                      <span style={{ color:SC[s.status], fontWeight:800, fontSize:14, fontFamily:"'Space Mono',monospace" }}>{s.score}</span>
                    </div>
                  </div>
                  <div style={{ height:5, background:"#1e293b", borderRadius:3, overflow:"hidden" }}>
                    <div style={{ width:`${s.score}%`, height:"100%", background:SC[s.status], borderRadius:3, transition:"width 1s ease" }}/>
                  </div>
                  {!aiFailed && s.recommendations.length > 0 && (
                    <div style={{ marginTop:6, paddingLeft:10, borderLeft:`2px solid ${SC[s.status]}40` }}>
                      {s.recommendations.slice(0, showCount).map((r,j) => <p key={j} style={{ color:"#64748b", fontSize:12.5, margin:"3px 0", lineHeight:1.5 }}>→ {r}</p>)}
                      {hasMore && <button onClick={() => setExpanded(p => ({ ...p, [s.name]: !p[s.name] }))} style={{ background:"none", border:"none", color:"#6366f1", fontSize:11.5, cursor:"pointer", padding:"4px 0", fontWeight:600 }}>{isExp ? "▲ Show less" : `▼ Show ${s.recommendations.length - 2} more`}</button>}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div style={{ display:"flex", gap:12, marginBottom:16 }}>
            <button onClick={confirmRestart} style={{ flex:1, padding:14, background:"transparent", border:"1px solid #1e293b", borderRadius:14, color:"#64748b", fontSize:14, fontWeight:600, cursor:"pointer" }}>Start Over</button>
            <button onClick={() => setPhase("chat")} disabled={isAuditing} style={{ flex:2, padding:14, background:"linear-gradient(135deg,#6366f1,#8b5cf6)", border:"none", borderRadius:14, color:"#fff", fontSize:15, fontWeight:700, cursor:"pointer", boxShadow:"0 8px 24px rgba(99,102,241,.35)" }}>✦ Chat with GBP Expert AI →</button>
          </div>
        </div>
      </div>
    );
  }

  // ─────────────────────────────────────────────
  // CHAT PHASE
  // ─────────────────────────────────────────────
  if (phase === "chat") {
    return (
      <div style={{ height:"100vh", background:"#0a0f1e", fontFamily:"'DM Sans',sans-serif", display:"flex", flexDirection:"column" }}>
        <SpinStyle />
        <div style={{ padding:"14px 20px", borderBottom:"1px solid #111827", display:"flex", alignItems:"center", gap:12 }}>
          <button onClick={() => setPhase("results")} style={{ background:"transparent", border:"none", color:"#475569", cursor:"pointer", fontSize:20, padding:0 }}>←</button>
          <div style={{ width:34, height:34, borderRadius:"50%", background:"linear-gradient(135deg,#6366f1,#8b5cf6)", display:"flex", alignItems:"center", justifyContent:"center", fontSize:16 }}>✦</div>
          <div>
            <div style={{ color:"#f1f5f9", fontWeight:700, fontSize:14 }}>GBP Expert AI</div>
            <div style={{ color:"#22c55e", fontSize:11, display:"flex", alignItems:"center", gap:4 }}><span style={{ width:5, height:5, borderRadius:"50%", background:"#22c55e" }}/>Online • gpt-4o-mini</div>
          </div>
          {scores && <div style={{ marginLeft:"auto", fontFamily:"'Space Mono',monospace", fontSize:13, color:"#6366f1", fontWeight:700 }}>Score: {scores.overall}/100</div>}
        </div>
        <div style={{ flex:1, overflowY:"auto", padding:20 }} role="log" aria-label="Chat messages" aria-live="polite">
          {msgs.map((m,i) => <Bubble key={i} role={m.role} content={m.content}/>)}
          {aiLoading && <Bubble role="assistant" content="" typing/>}
          <div ref={endRef}/>
        </div>
        {msgs.length <= 1 && (
          <div style={{ padding:"0 20px 10px", display:"flex", gap:8, overflowX:"auto" }}>
            {["What's my biggest opportunity?","Build a 30-day action plan","Explain my lowest score","How do I get more reviews fast?"].map(p => (
              <button key={p} onClick={() => sendChat(p)} style={{ flexShrink:0, padding:"8px 14px", background:"#111827", border:"1px solid #1e293b", borderRadius:20, color:"#94a3b8", fontSize:12.5, cursor:"pointer", whiteSpace:"nowrap" }}>{p}</button>
            ))}
          </div>
        )}
        <div style={{ padding:"10px 20px 18px", display:"flex", gap:10 }}>
          <input type="text" value={input} onChange={e => setInput(e.target.value)} onKeyDown={e => e.key==="Enter" && !e.shiftKey && sendChat(input)} placeholder="Ask about your results…" style={{ flex:1, background:"#111827", border:"1px solid #1e293b", borderRadius:14, padding:"12px 16px", color:"#e2e8f0", fontSize:14, outline:"none" }}/>
          <button onClick={() => sendChat(input)} disabled={!input.trim() || aiLoading} style={{ width:46, height:46, borderRadius:12, background:input.trim()?"linear-gradient(135deg,#6366f1,#8b5cf6)":"#1e293b", border:"none", color:"#fff", fontSize:20, cursor:input.trim()?"pointer":"not-allowed" }}>↑</button>
        </div>
      </div>
    );
  }

  return <div style={{ minHeight:"100vh", background:"#0a0f1e", display:"flex", alignItems:"center", justifyContent:"center", color:"#ef4444" }}>Something went wrong.<br/><button onClick={confirmRestart}>Restart</button></div>;
}
