// Wine Babe scan engine. Built for speed (target: under a minute).
//
//   1. Identify (one fast call): read the label, find the winery website and
//      the wine's product page.
//   2. Cache: if this wine was scanned before, return that result at once.
//   3. Three focused lookups run in parallel, each going straight to the most
//      reliable source for its items, with a hard time limit:
//        - techSheet:   the winery's own tech sheet PDF (sugar, ABV, SO2, GMO, dosage, additives)
//        - farming:     winery sustainability / about / news pages and certifier listings
//        - vegan:       winery statement, then Barnivore
//   4. Merge: for each checklist item keep the strongest finding.
//
// Used by server.js (Fly / local) and the Netlify functions.

const { CHECKLIST, ALL_ITEMS, EVIDENCE } = require("../public/checklist.js");
const { AsyncLocalStorage } = require("async_hooks");
const { createUsage, addUsage, addExtra, summarizeUsage } = require("./cost.js");

// Collects token and web search usage for the scan running in this async context.
const usageScope = new AsyncLocalStorage();

// Haiku 5.5 is the fastest model and every step is a simple job. If a Haiku
// call errors, that step retries once on Sonnet 5.5.
const MODEL = process.env.WINE_BABE_MODEL || "claude-sonnet-5-5";
// Steps that need judgment (naming the wine and its site, choosing sources)
// run on Sonnet: in live tests Haiku often refused to name a wine from text.
const SMART_MODEL = process.env.WINE_BABE_SMART_MODEL || "claude-sonnet-5-5";
// The model for the lookups. Sonnet by default; set WINE_BABE_LOOKUP_MODEL to
// use a cheaper one.
const LOOKUP_MODEL = process.env.WINE_BABE_LOOKUP_MODEL || "claude-sonnet-5-5";
const lookupModel = () => (usageScope.getStore()?.testSonnet ? SMART_MODEL : LOOKUP_MODEL);
const BACKUP_MODEL = process.env.WINE_BABE_BACKUP_MODEL || "claude-sonnet-5-5";
// Reading an attached tech sheet is simple extraction, so it uses the fastest model.
const READ_MODEL = process.env.WINE_BABE_READ_MODEL || "claude-sonnet-5-5";
const HAS_KEY = Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
// Time budget (target: about 30s per scan).
const IDENTIFY_MS = Number(process.env.WINE_BABE_IDENTIFY_MS || 12000);
const LOOKUP_MS = Number(process.env.WINE_BABE_LOOKUP_MS || 20000);
const CACHE_DAYS = 30;

// The SDK is ESM only, so load it with a dynamic import. A static require()
// cannot resolve it and the Netlify bundler left it out of the function.
let clientPromise = null;
function getClient() {
  if (!HAS_KEY) return Promise.resolve(null);
  if (!clientPromise) {
    clientPromise = import("@anthropic-ai/sdk").then((sdk) => {
      const Anthropic = sdk.default || sdk.Anthropic || sdk;
      return new Anthropic();
    });
  }
  return clientPromise;
}

// ---------- schemas ----------

// The API allows at most 16 union typed fields per schema, so only the
// nutrition numbers are nullable. Text fields use "" for unknown.
const num = { type: ["number", "null"] };
const str = { type: "string" };
const EVIDENCE_ENUM = ["lab", "certified", "winery", "estimate", "none"];

const checkSchema = (ids) => ({
  type: "object",
  additionalProperties: false,
  required: ["id", "status", "evidence", "scope", "as_of", "detail", "source_url"],
  properties: {
    id: { type: "string", enum: ids },
    status: { type: "string", enum: ["pass", "fail", "unknown", "na"] },
    evidence: { type: "string", enum: EVIDENCE_ENUM },
    scope: { type: "string", enum: ["this_wine", "producer", "related_wine"] },
    as_of: str,
    detail: str,
    source_url: str,
  },
});

const SOURCES = {
  type: "array",
  items: { type: "object", additionalProperties: false, required: ["title", "url"], properties: { title: str, url: str } },
};

// Claims a label can print, mapped to checklist items.
const LABEL_CLAIM_MAP = {
  vegan: "vegan", gluten_free: "gluten_free", sustainable: "sustainable", organic: "organic", non_gmo: "non_gmo",
  hand_harvested: "hand_harvested", no_added_sugar: "no_added_sugar", no_added_flavors: "no_artificial_flavors",
  no_artificial_colors: "no_artificial_colors", no_artificial_sweeteners: "no_artificial_sweeteners", estate_grown: "estate_grown",
  family_owned: "family_owned", single_vineyard: "single_vineyard", native_yeast: "yeast", no_added_water: "no_added_water",
  // "No added sulfites / senza solfiti aggiunti / sans sulfites ajoutés": the producer says how sulfites were handled.
  no_added_sulfites: "sulfites",
};
const LABEL_CLAIMS = Object.keys(LABEL_CLAIM_MAP);
const CLAIM_TEXT = {
  vegan: "Vegan status", gluten_free: "Gluten free", sustainable: "Sustainably farmed", organic: "Organic", non_gmo: "Non GMO",
  hand_harvested: "Hand harvested", no_added_sugar: "No added sugar", no_added_flavors: "No added flavors", no_artificial_colors: "No artificial colors",
  no_artificial_sweeteners: "No artificial sweeteners", estate_grown: "Estate grown", family_owned: "Family owned", single_vineyard: "Single vineyard",
  native_yeast: "Native yeast", no_added_water: "No added water", no_added_sulfites: "No added sulfites",
};

// Claims about this wine published online: brand / winery site, distributor,
// importer or retailer listings.
const ONLINE_CLAIMS_SCHEMA = {
  type: "object", additionalProperties: false, required: ["claims"],
  properties: {
    claims: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["claim", "source_kind", "url", "quote", "this_wine"],
        properties: {
          claim: { type: "string", enum: LABEL_CLAIMS },
          source_kind: { type: "string", enum: ["brand", "winery", "importer", "distributor", "retailer"] },
          url: { type: "string" },
          quote: { type: "string" },
          this_wine: { type: "boolean" },
        },
      },
    },
  },
};
const ONLINE_CLAIMS_SYSTEM = `You find what is published online about one wine for the Wine Babe app: the brand or winery website, the importer or distributor, and online retailers (World Market, Total Wine, Wine.com, Drizly, grocery chains, specialty shops).
Run the searches you are given, then read the most useful pages (the brand's own page first, then distributor and retailer product pages).
For each claim a page makes about this wine, return one entry: claim (from the list), source_kind (brand = the wine brand's own site, winery = the producer's site, importer, distributor, retailer), url (the page), quote (the exact words, short), this_wine (true if the page is about this exact wine; false if it is a brand wide statement).
Claims to look for: vegan, gluten free, sustainable / sustainably farmed, organic, non GMO, hand harvested (also "manual harvest", "harvested manually", "hand picked", vendange manuelle, vendemmia manuale, cosecha manual), no added sugar, no added flavors / no flavor additives, no artificial colors, no artificial sweeteners, estate grown, family owned, single vineyard, native yeast, no added water.
Only claims the page actually states. Never infer: "low sugar" is not "no added sugar"; "natural" is not "organic". If nothing is found, return an empty list.`;

const IDENTIFY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["identified", "wine", "winery_website", "product_page_url", "note", "label_marks", "ean", "bottle_size", "qr_visible", "qr_box", "label_nutrition", "label_claims"],
  properties: {
    identified: { type: "boolean" },
    ean: { type: "string", description: "Barcode digits (EAN / GTIN) printed under the barcode, if visible in the photo, else empty." },
    bottle_size: { type: "string", description: "Bottle size if shown or stated (e.g. 750 ml, 1.5 l), else empty." },
    qr_visible: { type: "boolean", description: "True if a QR code is visible anywhere in the photo." },
    qr_box: {
      type: "object", additionalProperties: false, required: ["x", "y", "w", "h"],
      description: "Where the QR code is, as fractions of the photo's width and height (0 to 1). All 0 if none.",
      properties: { x: { type: "number" }, y: { type: "number" }, w: { type: "number" }, h: { type: "number" } },
    },
    label_nutrition: {
      type: "object", additionalProperties: false,
      required: ["energy_kcal_100ml", "energy_original", "sugars_100ml", "carbs_100ml", "printed_text"],
      description: "Nutrition printed on the bottle label itself (EU labels must print energy, e.g. 'E (100 ml) = 85 kcal'). Null / empty if not visible.",
      properties: {
        energy_kcal_100ml: { type: ["number", "null"] },
        energy_original: str,
        sugars_100ml: { type: ["number", "null"] },
        carbs_100ml: { type: ["number", "null"] },
        printed_text: str,
      },
    },
    label_claims: {
      type: "object", additionalProperties: false,
      required: ["printed_text", "abv", "calories_per_5oz", "sugar_g_per_5oz", "sugar_under_1g", "carbs_g_per_5oz", "claims", "bottled_by", "barcode"],
      description: "Facts and claims printed on the bottle (front or back label). Null / false / empty when not printed. Never guess.",
      properties: {
        printed_text: str,
        abv: { type: ["number", "null"] },
        calories_per_5oz: { type: ["number", "null"] },
        sugar_g_per_5oz: { type: ["number", "null"] },
        sugar_under_1g: { type: "boolean" },
        carbs_g_per_5oz: { type: ["number", "null"] },
        claims: { type: "array", items: { type: "string", enum: LABEL_CLAIMS } },
        bottled_by: { type: "string", description: "The 'Produced and bottled by / Vinted and bottled by / Bottled by / Imported by / Prodotto e imbottigliato da' line as printed, with company and town. Empty if not visible." },
        barcode: { type: "string", description: "Digits printed under the barcode (UPC / EAN), if readable. Empty otherwise." },
      },
    },
    label_marks: {
      type: "array",
      items: { type: "string" },
      description: "Certification logos and claims visible on the label, written out: e.g. 'EU organic leaf logo', 'AB Agriculture Biologique logo', 'IT-BIO-006', 'Senza OGM', 'Vino biologico'. Empty if none or no photo.",
    },
    wine: {
      type: "object",
      additionalProperties: false,
      required: ["name", "producer", "vintage", "region", "country", "grapes", "style"],
      properties: { name: str, producer: str, vintage: str, region: str, country: str, grapes: str, style: str },
    },
    winery_website: str,
    product_page_url: str,
    note: str,
  },
};

const agentSchema = (ids, withNutrition) => {
  const props = { checks: { type: "array", items: checkSchema(ids) }, sources: SOURCES };
  const required = ["checks", "sources"];
  if (withNutrition) {
    props.nutrition = {
      type: "object",
      additionalProperties: false,
      required: ["abv", "residual_sugar_g_l", "calories_5oz", "carbs_5oz", "total_so2_mg_l", "free_so2_mg_l", "ph", "ta_g_l", "source"],
      properties: {
        abv: num, residual_sugar_g_l: num, calories_5oz: num, carbs_5oz: num,
        total_so2_mg_l: num, free_so2_mg_l: num, ph: num, ta_g_l: num,
        source: { type: "string", enum: EVIDENCE_ENUM },
      },
    };
    props.tech_sheet_url = str;
    props.tech_sheet_vintage = str;
    required.push("nutrition", "tech_sheet_url", "tech_sheet_vintage");
  }
  return { type: "object", additionalProperties: false, required, properties: props };
};

// ---------- which lookup owns which items ----------
// Items may appear in more than one lookup; the merge keeps the best finding.

const TECH_IDS = [
  "tech_sheet", "sugar_under_1g", "no_added_sugar", "zero_dosage", "calories", "carbs", "abv",
  "non_gmo", "no_artificial_flavors", "no_natural_flavors", "no_artificial_colors", "no_artificial_sweeteners",
  "gluten_free", "traditional_fermentation", "no_added_water", "no_unnecessary_additives", "sulfites", "yeast",
  "minimal_intervention", "no_concentrates", "temp_controlled", "origin", "single_vineyard", "grape_variety",
  "vintage", "traceability", "vegan", "organic", "hand_harvested",
];
// Items a tech sheet actually covers; the PDF read fills only these.
const SHEET_IDS = [
  "tech_sheet", "sugar_under_1g", "no_added_sugar", "zero_dosage", "calories", "carbs", "abv", "non_gmo",
  "gluten_free", "sulfites", "yeast", "vegan", "organic", "hand_harvested", "grape_variety", "vintage", "origin",
  "single_vineyard", "no_concentrates", "no_unnecessary_additives", "traditional_fermentation", "temp_controlled",
];
const FARM_IDS = [
  "organic", "sustainable", "hand_harvested", "minimal_pesticide", "no_synthetic_herbicides", "biodiversity",
  "water_conservation", "regenerative", "estate_grown", "family_owned", "certifications", "non_gmo",
];
const VEGAN_IDS = ["vegan", "gluten_free", "heavy_metals"];

const itemList = (ids) =>
  ALL_ITEMS.filter((i) => ids.includes(i.id)).map((i) => `- ${i.id}: ${i.label}. ${i.ask}`).join("\n");

// ---------- prompts ----------

const RULES = `Rules for each check:
- A clear winery statement is enough for a pass (evidence "winery"): on the winery's site, its tech sheet, or its importer's page. Shop, retailer, review and marketplace pages do not count as evidence: if they are the only source, the item is "unknown". A certificate or certifier listing is "certified". Lab numbers on a tech sheet are "lab". A calculation is "estimate".
- status "pass" when a source supports it, "fail" when a source contradicts it (residual sugar above 6.76 g/L, i.e. more than 1 g per 5 oz, egg white or casein fining, sugar added at dosage), "unknown" when you found nothing, "na" when it does not apply (zero_dosage for a still wine). Never guess a pass.
- scope: "this_wine" (source is about this exact wine), "producer" (winery wide statement, e.g. "all our wines are vegan", "150 ha certified SQNPI"), "related_wine" (a sister wine's tech sheet from the same producer; name it in the detail).
- as_of: date or year of the statement or document if shown, else "".
- detail: at most 15 words for a shopper, with the number or quoted wording when there is one.
- source_url: the page that supports it, or "".
- Manual harvest is the same as hand harvested: "manual harvest", "harvest: manual", "harvested manually", "hand picked", "vendemmia manuale", "vendange manuelle" all pass hand_harvested.
- A source that states the opposite is a verified negative: status "fail" with the quoted wording in detail, never "pass". E.g. Barnivore "Not Vegan" or "not vegan" is vegan "fail"; "we are not certified organic" with no documented organic farming is organic "fail" (if organic farming is documented, organic "pass" and the detail says "not certified organic").
- Never pass an item because something is not mentioned: absence is not evidence. "No added sugar", "No artificial flavors" and similar pass only when the producer states it or an ingredient list declared complete shows it.
- Return one check for every id listed. Be fast: stop as soon as you have the answers; do not research beyond your listed sources.`;

// Brand + wine name, without repeating the brand when the name already has it
// ("Terracotta" + "Terracotta Pinot Grigio" -> "Terracotta Pinot Grigio").
const brandAndName = (w) => {
  const prod = String(w.producer || "").trim(), name = String(w.name || "").trim();
  return !prod || name.toLowerCase().startsWith(prod.toLowerCase()) ? name : `${prod} ${name}`;
};

const wineLine = (w) =>
  `${w.producer} ${w.name}${w.vintage ? ` ${w.vintage}` : ""} (${[w.style, w.grapes, w.region, w.country].filter(Boolean).join(", ")})`;

const IDENTIFY_SYSTEM = `You identify wines for the Wine Babe app, fast.
From the label photo or text, identify producer, wine name, vintage, region, country, grapes and style (for sparkling, the dosage term on the label: Brut Nature, Pas Dosé, Dosaggio Zero, Extra Brut, Brut, Extra Dry...).
Then find the winery's official website and this wine's product page on it, with at most one web search. Be quick. Prefer the winery's own domain over shops.
Name the wine the same way every time, so one bottle is always one wine: producer is the BRAND printed largest on the label, in its short form (LYBL, not "LYBL (Live Your Best Life)", "LYBL Wines" or the parent company Scheid Family Wines; Whispering Angel's producer is Château d'Esclans). name is the wine WITHOUT the brand's words (Cabernet Sauvignon, not "LYBL Cabernet Sauvignon"; Italian Bianco, not "Avaline Italian Bianco"), keeping the range, appellation and style words that are printed.
A name without a vintage is fine: identify the wine and leave vintage "" (non vintage or latest).
No producer given (e.g. "Pinot Noir Rosé Single Fermentation"): use your web search on the exact name to find which winery makes it. If the results point to one producer's wine, identify it with that producer. If several fit, pick the most popular one and say so in note. Watch for different wineries sharing a family name (e.g. Ciccio Zaccagnini in Abruzzo makes the "Zeta" line; Fratelli Zaccagnini in Marche makes Rosso Piceno): match the wine line and appellation to the right producer and its own website (Ciccio Zaccagnini is cantinazaccagnini.it, Fratelli Zaccagnini is zaccagnini.it), and say in note if the name mixes them. winery_website must belong to the producer you named.
From a label photo, also list in label_marks every certification logo, code and claim you can see: EU organic leaf (Euroleaf), AB Agriculture Biologique, Demeter, codes like IT-BIO-006 or FR-BIO-01, and words like Sans OGM, Senza OGM, Privo di OGM, Non OGM, Vino biologico, Uve biologiche, Da agricoltura biologica, Vin biologique. If the barcode is visible, put its printed digits in ean. Say whether a QR code is visible (qr_visible) and where (qr_box, fractions of the photo). Read any nutrition printed on the label into label_nutrition exactly: EU labels show energy per 100 ml (e.g. "E (100 ml) = 357 kJ / 85 kcal"); copy the printed text into printed_text, kcal per 100 ml into energy_kcal_100ml (kJ / 4.184 if only kJ), and sugars or carbohydrates per 100 ml only if printed. Never estimate these. With text input only, label_marks is [] and ean is "".
There may be two photos: the front label and the back label of the same bottle. Read both. In label_claims, copy what the label itself prints ("Made with organic grapes" and "Organic" count as the organic claim): alcohol (ABV %), calories per serving (US labels give it per 5 oz serving; use it as calories_per_5oz when the serving is 5 oz or not stated; convert per 100 ml x 1.4787), sugar per 5 oz in grams (sugar_under_1g true for "<1g sugar", "less than 1 g sugar", "zero sugar"), carbs per 5 oz, and every claim printed (vegan, gluten free, sustainably farmed / sustainable, organic, non GMO, hand harvested or manual harvest (the same claim, flag it as hand harvested), no added sugar, no added flavors, and the rest of the list). printed_text: the claim line(s) word for word. bottled_by: the "Produced / Vinted / Bottled / Imported by" line as printed. barcode: the digits under the barcode. Only what is printed on this bottle; nothing from memory or the web. With text input only, label_claims is all null, false and empty.
Never ask for a photo or more details. Always give your best guess for anything that looks like a wine (even just a grape or style, e.g. "Pinot Grigio"): fill what you can and leave the rest "". Only set identified false when the input is clearly not a wine at all (a person, a scene, a different product), and explain in note. Unknown text fields are "".`;

const PDF_URLS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["pdf_urls"],
  properties: { pdf_urls: { type: "array", items: { type: "string" } } },
};

// "<wine> nutrition facts" search: finds the winery's own spec / nutrition
// page and any figures it states. Figures only count when the source is the
// winery or its importer.
const NUTRITION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["pages", "calories_5oz", "carbs_5oz", "sugar_g_5oz", "residual_sugar_g_l", "abv", "source_url", "source_kind"],
  properties: {
    pages: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["url", "kind"],
        properties: { url: { type: "string" }, kind: { type: "string", enum: ["winery", "importer", "retailer", "other"] } },
      },
    },
    calories_5oz: { type: ["number", "null"] },
    carbs_5oz: { type: ["number", "null"] },
    sugar_g_5oz: { type: ["number", "null"] },
    residual_sugar_g_l: { type: ["number", "null"] },
    abv: { type: ["number", "null"] },
    source_url: { type: "string" },
    source_kind: { type: "string", enum: ["winery", "importer", "retailer", "other", "none"] },
  },
};
const NUTRITION_SEARCH_SYSTEM = `You look up a wine's published nutrition facts and specs for the Wine Babe app, fast.
First run a web search with exactly the query you are given (the full wine name followed by "nutrition facts").
If those results don't state this wine's ABV, either search "<full wine name> ABV" or fetch one retailer listing for this exact wine (Total Wine, Spec's, Wine.com, Drizly and similar list "ABV" or "Alcohol %"), and take the ABV from it.
Return:
- pages: up to 4 result pages, the winery's own product / specs / nutrition page first, each tagged winery, importer, retailer or other.
- The figures given for THIS wine by the best source (winery first; otherwise importer, then any page in the results that states them for this wine, such as a wine site, nutrition database or retailer): calories, carbohydrates and sugar per 5 oz (148 ml) serving (convert other serving sizes), residual sugar in g/L if stated, ABV. Use null for anything not stated. Ranges count: use the midpoint for calories and carbs, the highest value for sugar.
- ABV is printed on almost every retail listing: always return it when any result states it for this wine (if listings differ, use the most common value).
- source_url and source_kind of the page the figures came from ("none" if no figures).`;

// Alcohol by volume from any listing: retail pages almost always state it,
// and with ABV the calories can be calculated.
const ABV_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["abv", "source_url"],
  properties: { abv: { type: "number" }, source_url: str },
};
const ABV_SYSTEM = `You find a wine's alcohol by volume (ABV) for the Wine Babe app, fast.
Run a web search with exactly the query you are given. Read the ABV for this exact wine from the results (retail listings such as Total Wine, Spec's, Wine.com, Drizly show "ABV" or "Alcohol %"). If the snippets don't show it, fetch one retail listing for this exact wine.
Return abv as a number (e.g. 13) and the source_url it came from. If listings differ, use the most common value. Return abv 0 and empty source_url if not found.`;

const SHEET_SEARCH_SYSTEM = `You find a wine's official technical sheet for the Wine Babe app, fast.
Run exactly one web search, with exactly the query you are given (the full wine name followed by "tech specs").
Return up to 5 URLs from the results that are this wine's tech sheet or spec page (PDFs first, then the winery's own spec page), best match for this exact wine first. Return an empty list if none.`;

const techPrompt = (w, site, page) => `You read a wine's technical sheet for the Wine Babe app. Wine: ${wineLine(w)}.
Winery website: ${site || "unknown"}. Product page: ${page || "unknown"}.

Most reliable source: the winery's own tech sheet (PDF). Steps, in order, stop once you have it:
1. Call find_page_links on the product page (or the winery's products / downloads page) and web_fetch the PDF that matches this wine (match the name in the file name or link text; prefer English).
2. If that fails, one web search: "<producer> <wine> scheda tecnica OR technical sheet OR fiche technique pdf", then fetch the best PDF.
3. If there is no sheet for this exact wine, use a sister wine's sheet from the same producer (scope "related_wine"); winery wide lines like NO OGM / GMO free, allergens and fining usually appear on every sheet.
Read every line: residual sugar, ABV, total and free SO2 (if a range, use the highest value and quote the range), pH, acidity, GMO, allergens, vegan, fining, yeast, dosage, harvest, vineyard.

Nutrition per 5 oz (148 ml): if calories or carbs are not published, calculate them (alcohol g = 148 x ABV/100 x 0.789 x 7 kcal; carbs ~ sugar g + 0.5; sugar g = residual sugar g/L x 0.148) and mark those checks "estimate". Leave numbers null rather than invent them. nutrition.source = evidence behind the sugar number.
zero_dosage: sparkling with no sugar added at dosage (Brut Nature, Pas Dosé, Dosaggio Zero, or 0 g/L dosage); the label term alone is winery evidence. Still wines: "na".
no_added_sugar: any sugar, concentrate or sweetener added at any stage.
tech_sheet_vintage: vintage the sheet covers if stated, else "".

${RULES}

Items:
${itemList(TECH_IDS)}`;

const SEALS_NOTE = 'Look at the WHOLE page as a person would, not only the typed text: seals, logos, icons and badges anywhere on the sheet (usually at the bottom or in the margins) count as printed statements. A vegan logo is a vegan claim; an organic leaf or "Certificato Biologico" is an organic certification; "Senza Solfiti Aggiunti / No Added Sulfites / Sans Sulfites Ajoutés" means no added sulfites; also gluten free, non GMO and sustainability seals. Quote the seal wording in the detail.';
const sheetPrompt = (w) => `You read a wine's attached technical sheet for the Wine Babe app. Wine: ${wineLine(w)}.
Use only the attached sheet. ${SEALS_NOTE} Read every line: residual sugar, ABV, total and free SO2, pH, acidity, GMO, allergens, vegan, fining, yeast, dosage, harvest, vineyard, grapes, origin.
Residual sugar may be labelled "sugars", "sugars (glucose + fructose)", "residual sugar", "RS", "zuccheri", "zuccheri residui", "sucres résiduels", "azúcar residual", "Restzucker". It may be given in g/L, as a percent (0.3% = 3 g/L), or per bottle ("SUGAR CONTENT: 11g/750ML" = 11 / 0.75 = 14.7 g/L; per 100 ml x 10): convert to g/L and quote the printed wording in the detail.
For ANY range (sugar 2 - 3 g/L, SO2 130 - 145 mg/L), use the highest value and quote the range in the detail. Labels and values may be listed in separate blocks in the same order; match them by position.
If the sheet is for a sister wine of the same producer, use scope "related_wine" and say which wine.
Nutrition per 5 oz (148 ml): if calories or carbs are not printed, calculate them (alcohol g = 148 x ABV/100 x 0.789 x 7 kcal; carbs ~ sugar g + 0.5; sugar g = residual sugar g/L x 0.148) and mark those checks "estimate". Leave numbers null rather than invent them. nutrition.source = evidence behind the sugar number ("lab" when the sheet gives it).
tech_sheet: "pass" with evidence "lab" ONLY if the document gives laboratory analysis numbers (residual sugar, SO2, pH, acidity or similar). A brochure, tasting booklet or notes without analysis numbers is "unknown" with detail "Document found, but no lab analysis". zero_dosage: sparkling with no sugar added at dosage (Brut Nature, Pas Dosé, Dosaggio Zero, 0 g/L dosage); still wines "na".
tech_sheet_vintage: vintage the sheet covers if stated, else "".

${RULES}

Items:
${itemList(SHEET_IDS)}`;

const farmPrompt = (w, site) => `You check farming practices and certifications for the Wine Babe app. Wine: ${wineLine(w)}.
Winery website: ${site || "unknown"}.

Most reliable sources, in order, stop once you have the answers:
1. One web search for certifications by winery name with that country's certifiers, then fetch the single most useful result (the winery's sustainability page if it shows up). Italy: SQNPI, Equalitas, VIVA, biologico. France: HVE, Terra Vitis, AB. Spain: ecológico. USA: SIP Certified, LODI RULES, Napa Green, CCOF, CCSW. New Zealand: SWNZ. Germany: Ecovin, FairChoice. Organic: EU organic, USDA Organic, Demeter.
A winery page or dated announcement that names a certification is "certified", scope "producer", with as_of the date.

${RULES}

Items:
${itemList(FARM_IDS)}`;

const veganPrompt = (w, site) => `You check vegan status for the Wine Babe app. Wine: ${wineLine(w)}.
Winery website: ${site || "unknown"}.

Most reliable sources, in order, stop once you have the answer:
1. Barnivore (barnivore.com): one web search "barnivore <producer>" and fetch the producer's entry; it quotes the winery's own reply and date. That is evidence "winery", scope "producer", as_of the date.
2. If not on Barnivore: one search for the winery's own vegan statement (site or importer).
gluten_free: only pass if a source states it. heavy_metals: only pass if lab results for lead / arsenic / cadmium are published; otherwise "unknown".

${RULES}

Items:
${itemList(VEGAN_IDS)}`;

// ---------- professional critic ratings ----------
// Scores from wine critics and publications (Wine Enthusiast, Wine Spectator,
// James Suckling, Decanter, Vinous, Wine Advocate ...). Consumer apps are not
// critics, so Vivino and CellarTracker averages are left out.

const RATINGS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["ratings"],
  properties: {
    ratings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["publication", "score", "scale", "vintage", "source_url"],
        properties: { publication: str, score: { type: "number" }, scale: { type: "number" }, vintage: str, source_url: str },
      },
    },
  },
};

const ratingsPrompt = (w) => `You find professional critic ratings for the Wine Babe app. Wine: ${wineLine(w)}.

One web search for this wine's critic scores (for example "<producer> <wine name> rating Wine Enthusiast Wine Spectator James Suckling Decanter Vinous"), then fetch the single most useful page (the winery's or importer's press / accolades page lists several at once).
Only professional critics and publications: Wine Enthusiast, Wine Spectator, Wine Advocate (Robert Parker), James Suckling, Decanter, Vinous, Jancis Robinson, Jeb Dunnuck, Tasting Panel, Wine & Spirits, Gambero Rosso, Falstaff, Bettane+Desseauve and similar. Do NOT include Vivino, CellarTracker, Wine-Searcher averages, shop staff picks or medals without a score.
Each rating: publication name, the numeric score exactly as published, scale (100, or 20 for Jancis Robinson style scores), the vintage it was given to ("NV" for non vintage, "" if unknown), and source_url of the page showing it.
Only this exact wine: a different cuvee, tier or appellation from the same producer is a different wine (Beaujolais vs Beaujolais-Villages, Chardonnay vs Reserve Chardonnay, Brut vs Brut Nature), so leave those out. One score per publication per vintage.
Only list scores you actually saw on a page. Never guess or round. Up to 8 ratings, the wine's own vintage first, then newest vintages. Return an empty list if you find none.`;

function cleanRatings(raw, wine) {
  const want = String(wine.vintage || "").trim();
  const seen = new Set();
  return (raw?.ratings || [])
    .map((x) => ({
      publication: String(x.publication || "").trim().slice(0, 60),
      score: Number(x.score),
      scale: Number(x.scale) === 20 ? 20 : 100,
      vintage: String(x.vintage || "").trim().slice(0, 8),
      source_url: /^https?:\/\//.test(x.source_url || "") ? x.source_url : "",
    }))
    .filter((x) => x.publication && !/vivino|cellartracker|wine-searcher/i.test(x.publication) && x.score > 0 && x.score <= x.scale && (x.scale === 20 || x.score >= 50))
    .filter((x) => { const k = `${x.publication.toLowerCase()}|${x.vintage}`; return !seen.has(k) && seen.add(k); })
    .sort((a, b) => (b.vintage === want) - (a.vintage === want) || (parseInt(b.vintage) || 0) - (parseInt(a.vintage) || 0) || b.score / b.scale - a.score / a.scale)
    .slice(0, 8);
}

// ---------- typical values by style ----------
// Used only when nothing is published for this wine, and always labeled as
// typical for the style. Residual sugar g/L, ABV %, total SO2 mg/L.
function typicalProfile(w) {
  const t = ` ${norm(`${w.style} ${w.name} ${w.grapes} ${w.region}`)} `;
  const has = (...words) => words.some((x) => t.includes(` ${x} `));
  if (has("port", "porto", "sherry", "madeira", "marsala", "fortified")) return { label: "fortified wine", abv: 19.5, rs: 90, so2: 100 };
  if (has("moscato", "asti")) return { label: "Moscato", abv: 7, rs: 90, so2: 150 };
  if (has("sauternes", "icewine", "tokaji", "dessert", "sweet") || t.includes(" late harvest ") || t.includes(" ice wine ")) return { label: "dessert wine", abv: 11, rs: 100, so2: 200 };
  if (has("sparkling", "spumante", "champagne", "prosecco", "cava", "cremant", "frizzante", "brut", "sekt", "lambrusco", "franciacorta")) {
    let rs = 9, label = "Brut sparkling wine";
    if (t.includes(" brut nature ") || t.includes(" pas dose ") || t.includes(" dosaggio zero ") || t.includes(" zero dosage ") || t.includes(" extra brut ")) { rs = 2; label = "Brut Nature sparkling wine"; }
    else if (t.includes(" extra dry ")) { rs = 15; label = "Extra Dry sparkling wine"; }
    else if (has("demi", "dolce", "doux", "dry")) { rs = 30; label = "off-dry sparkling wine"; }
    else if (has("brut")) { rs = 8; }
    else if (has("prosecco")) { rs = 14; label = "Prosecco"; }
    return { label, abv: 11.5, rs, so2: 100 };
  }
  if (has("rose", "rosato", "rosado", "blush")) return { label: "dry rosé", abv: 12.5, rs: 4, so2: 120 };
  if (has("riesling", "gewurztraminer", "moscatel") || t.includes(" white zinfandel ") || t.includes(" off dry ") || has("semi")) return { label: "off-dry white", abv: 11, rs: 15, so2: 150 };
  if (has("red", "rosso", "tinto", "rouge", "cabernet", "merlot", "noir", "syrah", "shiraz", "zinfandel", "malbec", "sangiovese", "tempranillo",
    "grenache", "garnacha", "chianti", "rioja", "beaujolais", "gamay", "nebbiolo", "barolo", "barbaresco", "montepulciano", "primitivo", "carmenere",
    "sirah", "bordeaux", "amarone", "valpolicella", "barbera", "dolcetto", "lambrusco", "nero", "mourvedre", "petit", "cotes")) return { label: "dry red", abv: 13.5, rs: 2.5, so2: 100 };
  return { label: "dry white", abv: 12.5, rs: 3, so2: 130 };
}

// ---------- ingredients ----------
// Published ingredient lists (EU e-labels behind the QR code, winery or
// importer spec pages). When none exist, typical ingredients for the style.
const INGREDIENTS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["found", "ingredients", "source", "source_url"],
  properties: {
    found: { type: "boolean" },
    ingredients: { type: "array", items: str },
    source: { type: "string", enum: ["winery", "importer", "elabel", "retailer", "none"] },
    source_url: str,
  },
};
const URL_LIST_SCHEMA = { type: "object", additionalProperties: false, required: ["urls"], properties: { urls: { type: "array", items: str } } };
const GROCER_INGREDIENTS_SCHEMA = {
  ...INGREDIENTS_SCHEMA,
  required: [...INGREDIENTS_SCHEMA.required, "product_urls"],
  properties: { ...INGREDIENTS_SCHEMA.properties, product_urls: { type: "array", items: str } },
};
const INGREDIENTS_SYSTEM = `You find a wine's published ingredient list for the Wine Babe app, fast.
Run a web search with exactly the query you are given (the full wine name followed by "ingredients"). Good sources: the EU e-label page behind the bottle's QR code (domains like e-label, u-label, wine-id, ilabel, winelabel), the winery's or importer's product / spec page, or a tech sheet that lists ingredients. Fetch the best page if the snippets don't show the list.
Ingredients are the things in the bottle (grapes, sugar, acids, preservatives, stabilizers, fining agents, yeast), never tasting notes, aromas or flavors like "blackberry" or "toasted oak". Only this exact wine. Return the ingredients in the order listed, in plain English (e.g. "Grapes", "Sucrose", "Acidity regulator: tartaric acid", "Preservative: sulfites"), with source winery, importer, elabel or retailer and the source_url. If no list is published, found false, empty list, source "none".`;

// No typical ingredient lists: when nothing is published, the app shows
// "Not verified" instead of a made up list.
function typicalIngredients() {
  return { ingredients: [], source: "none", source_url: "" };
}

// Shop pages that don't reflect this bottle: US grocery listings, or a URL
// naming another vintage.
function wrongShopPage(url, wine) {
  let host = "", path = "";
  try { const u = new URL(url); host = u.hostname.toLowerCase(); path = decodeURIComponent(u.pathname); } catch { return false; }
  if (/(instacart|randalls|kroger|safeway|walmart|target\.com|albertsons|wegmans|heb\.com|publix|vons|shoprite|meijer|samsclub|costco|foodlion|giantfood|stopandshop|harristeeter|jewelosco|totalwine|drizly|minibar)/.test(host)) return true;
  const wineYear = String(wine.vintage || "").match(/(19|20)\d{2}/)?.[0];
  const urlYears = path.match(/\b(19|20)\d{2}\b/g) || [];
  return Boolean(wineYear && urlYears.length && !urlYears.includes(wineYear));
}

function cleanIngredients(raw, wine) {
  const all = [...new Set((raw?.ingredients || []).map((x) => String(x).replace(/\s+/g, " ").trim()).filter((x) => x && x.length <= 80))];
  // Tasting words mistaken for ingredients (retail pages mix them up).
  const flavorish = /\b(flavou?rs?|aromas?|notes?|hints?|toast(ed)?|oak|spices?|berry|berries|cherr(y|ies)|plum|vanilla|chocolate|citrus|apple|pear|peach|floral|finish|palate|bouquet)\b/i;
  const list = all.filter((x) => !flavorish.test(x) || /grape|must|wine\b/i.test(x) && !/flavou?r|aroma|note/i.test(x)).slice(0, 15);
  if (all.length && list.length < all.length / 2) return typicalIngredients(wine);
  // Shop listings are often wrong (one "ingredient", another vintage): use
  // them only with at least two items including the sulphites line.
  // Walmart and Whole Foods publish full ingredient panels, so they are not
  // treated as an unreliable grocer here.
  const bigGrocer = HARD_SHOPS.test((() => { try { return new URL(raw?.source_url || "").hostname; } catch { return ""; } })());
  if (raw?.source === "retailer" && (list.length < 2 || !list.some((x) => /sulph|sulfi|solfit/i.test(x)) || (!bigGrocer && wrongShopPage(raw.source_url, wine)))) return typicalIngredients(wine);
  if (raw?.found && list.length && /^https?:\/\//.test(raw.source_url || "") && raw.source !== "none") {
    return { ingredients: list, source: raw.source, source_url: raw.source_url };
  }
  return typicalIngredients(wine);
}

// ---------- winery tasting notes ----------
// The winery's (or its importer's) own description of how the wine tastes.
// Critic reviews are not used here; those belong to the ratings card.

const TASTING_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["found", "notes", "flavors", "pairings", "source", "source_url"],
  properties: {
    found: { type: "boolean" },
    notes: str,
    flavors: { type: "array", items: str },
    pairings: { type: "array", items: str },
    source: { type: "string", enum: ["winery", "importer", "none"] },
    source_url: str,
  },
};

const tastingPrompt = (w, site, page) => `You find the winery's own tasting notes for the Wine Babe app. Wine: ${wineLine(w)}.
Winery website: ${site || "unknown"}. Product page: ${page || "unknown"}.

Steps, stop as soon as you have notes:
1. Fetch the winery's product page for this exact wine (search "<producer> <wine name> tasting notes food pairing" if you don't have it).
2. If the winery page is blocked, missing or has no notes, search "<producer> <wine name> importer tasting notes" and use the official importer's or distributor's page for the wine (e.g. Kobrand for Louis Jadot, Taub for Kim Crawford imports).
Some sites block fetching: then use the text the search results show from the winery's or importer's own page, with that page as source_url. Don't fetch PDFs or shop pages. Don't give up after the first try: always do step 2 before returning found false.
Use only the producer's or importer's own description, never critic reviews, shops or blogs. Only this exact wine: a different cuvee or appellation (Beaujolais vs Beaujolais-Villages) is a different wine.
notes: the tasting notes in 1 to 3 short plain sentences, close to their own words (aroma, palate, finish). Max 350 characters. Leave food out of notes.
pairings: the foods the winery or importer recommends with this wine, as short items in their words (e.g. "hors d'oeuvres", "mild cheeses", "roast chicken"). Up to 8. Empty if they give none; never invent pairings.
flavors: up to 8 short flavor and aroma words taken from those notes (e.g. "strawberry", "black cherry", "pepper").
source: "winery" or "importer". source_url: the page you read. If you find nothing, found false, empty notes, flavors and pairings, source "none".`;

function cleanTasting(raw) {
  if (!raw?.found || !/^https?:\/\//.test(raw.source_url || "")) return null;
  const notes = String(raw.notes || "").replace(/\s+/g, " ").trim().slice(0, 400);
  const pairings = [...new Set((raw.pairings || []).map((f) => String(f).replace(/\s+/g, " ").trim()).filter((f) => f && f.length <= 60))].slice(0, 8);
  if (notes.length < 15 && !pairings.length) return null;
  const flavors = [...new Set((raw.flavors || []).map((f) => String(f).trim().toLowerCase()).filter((f) => f && f.length <= 30))].slice(0, 8);
  return { notes, flavors, pairings, source: raw.source === "importer" ? "importer" : "winery", source_url: raw.source_url };
}

// ---------- custom tool: find document links on a page ----------
// web_fetch returns page text, not its links, so PDF tech sheets linked from
// a product page are easy to miss. This tool reads the raw HTML and returns
// the PDF and download links so Claude can web_fetch them next.

const LINK_WORDS = /(\.pdf\b|scheda|tecnic|technical|tech[-_ ]?sheet|fiche|ficha|datasheet|download|allegat|wp-content\/uploads)/i;

async function findPageLinks(url) {
  let u;
  try { u = new URL(url); } catch { return { error: "Invalid URL" }; }
  if (!/^https?:$/.test(u.protocol)) return { error: "Only http(s) URLs" };
  // Public sites only: never let a page steer this fetch at internal hosts.
  const h = u.hostname.toLowerCase();
  if (
    h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || !h.includes(".") ||
    /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h) || h.startsWith("[")
  ) return { error: "Only public websites" };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch(u, {
      signal: ctrl.signal,
      redirect: "follow",
      headers: { "User-Agent": "Mozilla/5.0 (compatible; WineBabeScanner/1.0)", Accept: "text/html,*/*" },
    });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const html = (await res.text()).slice(0, 3_000_000);
    const title = (html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || "";
    const seen = new Set();
    const links = [];
    const re = /<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(html)) && links.length < 40) {
      let href;
      try { href = new URL(m[1].trim(), res.url).href; } catch { continue; }
      const text = m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
      if (!/^https?:/.test(href) || seen.has(href)) continue;
      if (!LINK_WORDS.test(href) && !LINK_WORDS.test(text)) continue;
      seen.add(href);
      links.push({ url: href, text });
    }
    // Bare PDF URLs in scripts or data attributes.
    for (const pm of html.matchAll(/https?:\/\/[^"'\s<>()]+?\.pdf/gi)) {
      if (links.length >= 40) break;
      if (!seen.has(pm[0])) { seen.add(pm[0]); links.push({ url: pm[0], text: "" }); }
    }
    return { page: res.url, title: title.trim(), links };
  } catch (err) {
    return { error: err.name === "AbortError" ? "Timed out" : String(err.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- label photos online ----------
// Distributors, importers and shops often post photos of the front and back
// labels. These helpers pull label image URLs from a page and download them.
const LABEL_IMG_WORDS = /back|retro|rear|label|etichett|etiquet|etikett|front|fronte|bottle|shot|product|wine/i;
async function pageLabelImages(url, ms = 6000) {
  let u;
  try { u = new URL(url); } catch { return []; }
  if (!/^https?:$/.test(u.protocol) || !isPublicHost(u)) return [];
  try {
    let html = "";
    // Label photo pages: a short Bright Data wait, and none for Kroger (it rarely loads in time).
    if (/(^|\.)kroger\.com$/i.test(u.hostname)) return { images: [], pdfs: [] };
    if (HAS_UNLOCKER && HARD_SHOPS.test(u.hostname) && !OPEN_SHOPS.test(u.hostname)) html = await unlockedHtml(u.href, 15000);
    else {
      const res = await fetch(u, { signal: AbortSignal.timeout(ms), redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (compatible; WineBabeScanner/1.0)" } });
      if (res.ok) html = (await res.text()).slice(0, 3_000_000);
      else if ([401, 403, 429, 503].includes(res.status)) html = await unlockedHtml(u.href, 20000);
    }
    if (!html) return { images: [], pdfs: [] };
    const found = new Map();
    // Tech sheet / spec PDFs linked from the page.
    const pdfs = [...new Set([...html.matchAll(/href=["']([^"']+\.pdf[^"']*)["']/gi)].map((m) => { try { return new URL(m[1].replace(/&amp;/g, "&"), u).href; } catch { return ""; } }).filter(Boolean))]
      .sort((a, b) => Number(/tech|sheet|spec|fiche|scheda|ficha|data/i.test(b)) - Number(/tech|sheet|spec|fiche|scheda|ficha|data/i.test(a))).slice(0, 3);
    const add = (raw, ctx) => {
      if (!raw || raw.startsWith("data:")) return;
      let abs;
      try { abs = new URL(raw.replace(/&amp;/g, "&"), u).href; } catch { return; }
      if (!/\.(jpe?g|png|webp)(\?|$)/i.test(abs)) return;
      if (/logo|icon|sprite|favicon|banner|payment|flag|avatar|placeholder/i.test(abs)) return;
      const text = `${abs} ${ctx}`;
      let score = 0;
      if (/back|retro|rear|contro/i.test(text)) score += 3;
      if (/label|etichett|etiquet|etikett/i.test(text)) score += 2;
      if (/front|fronte/i.test(text)) score += 1;
      if (/bottle|shot|product|wine|gallery|zoom|large|full/i.test(text)) score += 0.5;
      if (/product gallery/.test(ctx)) score += 1.5;
      if (score > 0) found.set(abs, Math.max(found.get(abs) || 0, score));
    };
    for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
      const tag = m[0];
      const alt = (tag.match(/\balt=["']([^"']*)/i) || [])[1] || "";
      for (const a of ["data-zoom-image", "data-large_image", "data-src", "src"]) {
        const v = (tag.match(new RegExp(`\\b${a}=["']([^"']+)`, "i")) || [])[1];
        if (v) { add(v, alt); break; }
      }
      const srcset = (tag.match(/\bsrcset=["']([^"']+)/i) || [])[1];
      if (srcset) add(srcset.split(",").pop().trim().split(/\s+/)[0], alt);
    }
    for (const m of html.matchAll(/<a\b[^>]*href=["']([^"']+\.(?:jpe?g|png|webp)[^"']*)["'][^>]*>([\s\S]{0,200}?)<\/a>/gi)) add(m[1], m[2].replace(/<[^>]+>/g, " "));
    for (const m of html.matchAll(/<meta\b[^>]*property=["']og:image["'][^>]*content=["']([^"']+)/gi)) add(m[1], "product");
    // Product photo galleries kept in page data (Whole Foods, Amazon and many
    // shops): every angle of the bottle, back label included.
    for (const g of html.matchAll(/"(?:images|imageUrls|imageList|gallery|productImages|media)"\s*:\s*\[([^\]]{0,6000})\]/gi)) {
      for (const m of g[1].matchAll(/https?:\\?\/\\?\/[^"\s,]+?\.(?:jpe?g|png|webp)/gi)) add(m[0].replace(/\\\//g, "/"), "product gallery");
    }
    for (const m of html.matchAll(/https:\/\/m\.media-amazon\.com\/images\/I\/[A-Za-z0-9+%._-]+?\.jpg/g)) add(m[0], "product gallery");
    return { images: [...found.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([url, score]) => ({ url, score, page: u.href })), pdfs: pdfs.map((url) => ({ url, page: u.href })) };
  } catch {
    return { images: [], pdfs: [] };
  }
}

async function fetchImage(url, ms = 6000) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || !isPublicHost(u)) return null;
  try {
    const res = await fetch(u, { signal: AbortSignal.timeout(ms), redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (compatible; WineBabeScanner/1.0)" } });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 8000 || buf.length > 4.5 * 1024 * 1024) return null; // skip thumbnails and huge files
    const type = buf[0] === 0xff && buf[1] === 0xd8 ? "image/jpeg" : buf.subarray(1, 4).toString() === "PNG" ? "image/png" : buf.subarray(8, 12).toString() === "WEBP" ? "image/webp" : "";
    return type ? { media_type: type, data: buf.toString("base64") } : null;
  } catch {
    return null;
  }
}

// How well a tech sheet matches the wine: >0 means it is this wine.
const VARIETIES = ["pinot noir", "pinot grigio", "pinot gris", "pinot blanc", "cabernet sauvignon", "cabernet franc", "sauvignon blanc", "chardonnay", "merlot", "malbec",
  "zinfandel", "syrah", "shiraz", "grenache", "garnacha", "tempranillo", "sangiovese", "nebbiolo", "barbera", "riesling", "moscato", "muscat", "prosecco", "glera",
  "chenin blanc", "viognier", "gewurztraminer", "albarino", "verdejo", "rose", "rosato", "red blend", "white blend", "petite sirah", "carmenere", "primitivo", "montepulciano", "lambrusco", "champagne", "cava"];
function sheetFits(text, url, wine) {
  const t = norm(`${text.slice(0, 4000)} ${decodeURIComponent(String(url).split("/").pop() || "")}`);
  const target = norm(`${wine.name} ${wine.grapes} ${wine.style}`);
  const mine = VARIETIES.filter((v) => target.includes(v));
  const named = VARIETIES.filter((v) => t.includes(v));
  if (mine.length && !mine.some((v) => t.includes(v))) return 0; // not this variety
  const other = named.filter((v) => !mine.includes(v) && !target.includes(v));
  let score = mine.filter((v) => t.includes(v)).length * 3;
  const words = norm(wine.name).split(" ").filter((w) => w.length > 2 && !VARIETIES.some((v) => v.split(" ").includes(w)));
  score += words.filter((w) => t.includes(w)).length;
  // A sheet that is mainly about another variety (only mentions ours in passing) loses.
  if (other.length && !mine.length) return 0;
  score -= other.length;
  const y = String(wine.vintage || "");
  if (/^\d{4}$/.test(y) && t.includes(y)) score += 1;
  return Math.max(0, score);
}

const LABEL_PAGES_SCHEMA = {
  type: "object", additionalProperties: false, required: ["pages", "image_urls"],
  properties: {
    pages: { type: "array", items: { type: "object", additionalProperties: false, required: ["url", "kind"], properties: { url: { type: "string" }, kind: { type: "string", enum: ["brand", "winery", "importer", "distributor", "retailer", "other"] } } } },
    image_urls: { type: "array", items: { type: "string" } },
  },
};
const LABEL_PAGES_SYSTEM = `You find photos of one wine's bottle labels (front and especially back) for the Wine Babe app.
Distributors and importers usually post label images or label downloads (front label, back label, bottle shot, shelf talker) and tech sheets on the wine's page; stores that sell it (Trader Joe's, Total Wine, Whole Foods, Sprouts, Walmart, Target, wine shops) have product pages with label photos and sometimes a tech sheet. Run the searches you are given and return up to 6 pages for this exact wine that likely show its labels or link its tech sheet (distributor and importer first, then the brand's site, then store product pages), and any direct image URLs (.jpg, .png, .webp) of its labels you see in the results. Only this wine.`;

const LABEL_READ_SCHEMA = {
  type: "object", additionalProperties: false, required: ["this_wine", "label_claims"],
  properties: { this_wine: { type: "boolean" }, label_claims: null },
};
const LABEL_READ_SYSTEM = `You read photos of a wine bottle's labels found online, for the Wine Babe app. First check they show the wine named: same brand, same wine and same style or dosage (Brut is not Extra Brut, Brut Nature or Extra Dry; a Rosé is not the white). this_wine false if any label is a different wine or version, or not a label. Then fill label_claims with what is printed on these labels, exactly as on a bottle: alcohol, calories per 5 oz serving (US labels give it per serving; convert per 100 ml x 1.4787), sugar per 5 oz, sugar_under_1g for "<1g sugar", carbs per 5 oz, and every claim printed (vegan, gluten free, sustainable, organic, non GMO, hand harvested or manual harvest (the same claim), no added sugar, no added flavors, no added sulfites (senza solfiti aggiunti, sans sulfites ajoutés; "contains sulfites" is not this claim)...). printed_text: the claim lines word for word. bottled_by: the "Produced / Vinted / Bottled / Imported by" line as printed. barcode: the digits under the barcode if readable. Only what is printed and readable; never guess.`;

const FIND_LINKS_TOOL = {
  name: "find_page_links",
  description:
    "Read a web page's HTML and list its PDF, tech sheet and download links (url + link text). Use it on the winery's product or downloads page to find the tech sheet PDF, then web_fetch the PDF url it returns.",
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: ["url"],
    properties: { url: { type: "string", description: "Full http(s) URL of the page to inspect." } },
  },
  strict: true,
};

// ---------- server side tech sheet fetch ----------
// Fastest, most reliable path: read the product page's links ourselves, pick
// the PDF that best matches this wine, download it, and hand it to Claude as a
// document. No searching.

function isPublicHost(u) {
  const h = u.hostname.toLowerCase();
  return !(
    h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || !h.includes(".") ||
    /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h) || h.startsWith("[")
  );
}

// Style words that tell sister wines apart. A PDF named with one of these that
// the wine itself does not have is probably a different wine (Brut Bio vs Brut
// Nature, Extra Dry vs Brut).
const STYLE_WORDS = [
  "brut", "nature", "extra", "dry", "sec", "demi", "doux", "dosaggio", "zero", "pas", "dose", "bio", "organic",
  "biologico", "rose", "rosato", "rosado", "millesimato", "frizzante", "riserva", "reserve", "reserva", "superiore",
  "classico", "rive", "cartizze", "blanc", "noir", "rosso", "bianco", "late", "harvest", "ice", "sweet", "moscato",
  "cuvee", "vineyard", "estate", "limited", "magnum", "half",
];

// Style words a file must carry when the wine's name has them (dosage,
// sweetness, colour). Words like "single" or "estate" are not required.
const REQUIRED_STYLE = new Set([
  "brut", "nature", "extra", "dry", "sec", "demi", "doux", "dosaggio", "zero", "pas", "dose", "rose", "rosato",
  "rosado", "frizzante", "riserva", "reserve", "reserva", "late", "harvest", "ice", "sweet",
]);

const norm = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

// Ranks PDF candidates for this wine, best first. Drops award, price list and
// clearly mismatched files.
const TIER_WORDS = ["villages", "superieur", "superiore", "riserva", "reserva", "reserve", "gran", "grand", "premier", "cru", "classico", "rive", "cartizze"];

function rankPdfs(links, wine, siteUrl) {
  const nameNorm = norm(wine.name);
  const nameWords = nameNorm.split(" ").filter((w) => w.length > 2);
  // Style words the file must carry (from the wine name) and may carry (name or style).
  const requiredStyle = STYLE_WORDS.filter((w) => REQUIRED_STYLE.has(w) && nameNorm.split(" ").includes(w));
  const allowedStyle = new Set(norm(`${wine.name} ${wine.style}`).split(" "));
  const producerWords = norm(wine.producer).split(" ").filter((w) => w.length > 2);
  const year = /^\d{4}$/.test(String(wine.vintage || "")) ? String(wine.vintage) : "";
  let siteHost = "";
  try { siteHost = new URL(siteUrl).hostname.replace(/^www\./, ""); } catch {}
  const seen = new Set();
  return links
    .filter((l) => /\.pdf(\?|$)/i.test(l.url) && !seen.has(l.url) && seen.add(l.url))
    .map((l) => {
      let raw = l.url;
      try { raw = decodeURIComponent(l.url); } catch {}
      const fileName = raw.split("/").pop();
      const file = norm(`${fileName} ${l.text}`);
      const words = new Set(file.split(" "));
      // Organic is the same wine word in any language (Bio, Biologico, Biologique).
      const ORGANIC_WORDS = ["organic", "bio", "biologico", "biologique", "biologica", "organico", "ecologico", "okologisch"];
      const fileOrganic = ORGANIC_WORDS.some((w) => words.has(w));
      if (fileOrganic) words.add("organic");
      const wineOrganic = ORGANIC_WORDS.some((w) => nameNorm.split(" ").includes(w));
      // Close spellings count (Cuvée / Cuvè / Cuve): same first 4+ letters.
      const fileWords = [...words];
      const near = (w) => words.has(w) || (w.length >= 4 && fileWords.some((f) => f.length >= 4 && (w.startsWith(f) || f.startsWith(w))));
      const matched = nameWords.filter(near).length;
      // Plain Brut is the default sparkling style and file names often leave it out
      // ("Prosecco_Superiore.pdf"): it only counts as missing when the file names another
      // dosage (Extra Dry, Nature, Demi Sec...), which would make it a different wine.
      const OTHER_DOSAGE = ["nature", "extra", "dry", "sec", "demi", "doux", "dosaggio", "zero", "pas", "dose", "sweet"];
      const fileOtherDosage = OTHER_DOSAGE.some((w) => words.has(w));
      const missingStyle = requiredStyle.filter((w) => !words.has(w) && !(w === "brut" && !fileOtherDosage && requiredStyle.every((x) => x === "brut" || words.has(x)))).length;
      const conflicts = STYLE_WORDS.filter((w) => words.has(w) && !allowedStyle.has(w)).length;
      let score = matched * 1.5 - (nameWords.length - matched) * 0.5 - conflicts * 2;
      // The organic bottling and the regular one are different wines with different sheets.
      const organicMismatch = wineOrganic !== fileOrganic;
      if (producerWords.some((w) => words.has(w))) score += 1;
      if (/\b(en|eng|english)\b/.test(file)) score += 0.5;
      // Large formats (magnum, 1.5 l) are a separate sheet; prefer the standard bottle.
      if (/\b(15lt|15l|150cl|magnum|3lt|jeroboam)\b/.test(file)) score -= 1;
      if (/\b(scheda|tecnica|technical|tech|sheet|fiche|ficha|ts|tn)\b/.test(file)) score += 0.5;
      const junk = /\b(award|awards|medal|gold|silver|bronze|decanter|trophy|press|menu|price|prices|listino|catalog|catalogue|brochure)\b/.test(file);
      try { if (siteHost && new URL(l.url).hostname.replace(/^www\./, "").endsWith(siteHost)) score += 1; } catch {}
      // Newer uploads first (WordPress keeps the upload year in the path).
      const upload = raw.match(/\/uploads\/(20\d{2})\//);
      if (upload) score += Math.min(1.5, Math.max(0, (Number(upload[1]) - 2018) * 0.2));
      const fileYears = fileName.match(/\b(19|20)\d{2}\b/g) || [];
      if (year && fileYears.includes(year)) score += 1;
      else if (year && fileYears.length) score -= 0.5;
      // A sheet for a higher tier of the same wine (Beaujolais-Villages,
      // Riserva, Grand Cru ...) is a different wine.
      const otherTier = TIER_WORDS.some((w) => words.has(w) && !nameNorm.split(" ").includes(w));
      return { ...l, score, matched, missingStyle, junk, otherTier: otherTier || organicMismatch };
    })
    // Must match at least half the name, carry every style word in the name
    // (Brut Nature, not Brut), and not look like an award or price list.
    .filter((l) => l.matched >= Math.max(1, Math.ceil(nameWords.length * 0.5)) && l.missingStyle === 0 && !l.junk && !l.otherTier && l.score > 0)
    .sort((a, b) => b.score - a.score);
}

function pickPdf(links, wine, siteUrl) {
  return rankPdfs(links, wine, siteUrl)[0] || null;
}

async function fetchPdf(url, ms = 8000) {
  let u;
  try { u = new URL(url); } catch { return { error: "bad url" }; }
  if (!/^https?:$/.test(u.protocol) || !isPublicHost(u)) return { error: "not a public url" };
  try {
    const res = await fetch(u, { signal: AbortSignal.timeout(ms), redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (compatible; WineBabeScanner/1.0)" } });
    let buf;
    if (!res.ok) {
      // Blocked tech sheet: retry through Bright Data.
      if (![401, 403, 429, 503].includes(res.status) || !HAS_UNLOCKER) return { error: `HTTP ${res.status}` };
      buf = await unlockedFetch(u.href, Math.max(ms, 15000));
      if (!buf) return { error: `HTTP ${res.status}, unlocker failed` };
    } else buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 15 * 1024 * 1024) return { error: "too large" };
    if (buf.subarray(0, 4).toString() !== "%PDF") return { error: "not a PDF" };
    return { data: buf.toString("base64") };
  } catch (err) {
    return { error: err.name === "TimeoutError" || err.name === "AbortError" ? "timed out" : String(err.message || err) };
  }
}

// WordPress sites (very common for wineries) expose uploaded files through a
// public search API. Returns [{url, text}] PDF candidates, or [].
async function wpMediaSearch(origin, term) {
  const u = new URL("/wp-json/wp/v2/media", origin);
  u.searchParams.set("search", term);
  u.searchParams.set("mime_type", "application/pdf");
  u.searchParams.set("per_page", "20");
  u.searchParams.set("_fields", "source_url,title");
  if (!isPublicHost(u)) return [];
  try {
    const res = await fetch(u, { signal: AbortSignal.timeout(11000), headers: { "User-Agent": "Mozilla/5.0 (compatible; WineBabeScanner/1.0)", Accept: "application/json" } });
    if (!res.ok) return [];
    const list = await res.json();
    return Array.isArray(list)
      ? list.filter((m) => typeof m.source_url === "string").map((m) => ({ url: m.source_url, text: String(m.title?.rendered || "") }))
      : [];
  } catch {
    return [];
  }
}

// Search terms for the wine: its name without the producer, and the last two words.
function wineTerms(wine) {
  const prod = (wine.producer || "").toLowerCase().split(/\s+/);
  const words = (wine.name || "").split(/\s+/).filter((w) => w && !prod.includes(w.toLowerCase()));
  const terms = [words.join(" "), words.slice(-2).join(" ")].map((t) => t.trim()).filter(Boolean);
  // Wineries file the organic bottling as "Bio" (Italian, French, German).
  if (words.some((w) => /^organic$/i.test(w))) {
    terms.push(words.map((w) => (/^organic$/i.test(w) ? "Bio" : w)).join(" "));
    terms.push(`${words.find((w) => !/^(organic|doc|docg|igt|aoc)$/i.test(w)) || ""} Bio`.trim());
  }
  return [...new Set(terms)];
}

// Pull the text out of a PDF (base64). Sending Claude plain text is far faster
// than sending the PDF itself, which is processed page by page as images.
// Visible text of a web page (for winery spec pages that are not PDFs).
// Page HTML to plain text. Ingredient fields hidden in page data (Walmart and
// similar shops keep them in JSON) are pulled out first.
function htmlToText(html) {
  const hidden = [
    ...html.matchAll(/"(?:ingredients|ingredient_statement|ingredientStatement)"\s*:\s*"((?:[^"\\]|\\.){3,600})"/gi),
    ...html.matchAll(/"name"\s*:\s*"Ingredients"\s*,\s*"value"\s*:\s*"((?:[^"\\]|\\.){2,600})"/gi),
  ]
    .map((m) => `Ingredients: ${m[1].replace(/\\u003c[^>]*?\\u003e|\\n|\\"/g, " ")}`);
  const text = html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<nav[\s\S]*?<\/nav>|<footer[\s\S]*?<\/footer>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&[a-z#0-9]+;/gi, " ")
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
  return [...new Set(hidden)].join("\n") + (hidden.length ? "\n" : "") + text;
}

// Sites that block automated visits (big grocers). With a Bright Data Web
// Unlocker key set (BRIGHTDATA_API_KEY, optional BRIGHTDATA_ZONE), these pages
// are read through it; without a key they are skipped as before.
// Grocers and liquor stores read through Bright Data (they block plain fetches).
const GROCER_HOSTS = "walmart\\.com|target\\.com|kroger\\.com|totalwine\\.com|wegmans\\.com|albertsons\\.com|safeway\\.com|publix\\.com|meijer\\.com|heb\\.com|instacart\\.com|thrivemarket\\.com|freshdirect\\.com|bevmo\\.com|traderjoes\\.com|sprouts\\.com|wholefoodsmarket\\.com|amazon\\.(com|de|co\\.uk|it|fr)";
const HARD_SHOPS = new RegExp(`(^|\\.)(${GROCER_HOSTS})$`, "i");
// Stores whose pages load fine directly: read them without Bright Data (much
// faster); a blocked answer still falls back to it.
const OPEN_SHOPS = /(^|\.)(wholefoodsmarket\.com)$/i;
const GROCER_NAMES = "Walmart, Target, Kroger, Total Wine & More, Wegmans, Albertsons, Safeway, Publix, Meijer, H-E-B, Instacart, Thrive Market, FreshDirect, BevMo!, Trader Joe's, Sprouts, Whole Foods";
const HAS_UNLOCKER = Boolean(process.env.BRIGHTDATA_API_KEY);
// Last Bright Data error, for the scan diagnostics (never includes the key).
const BD_REQUEST_PRICE = 0.0015; // dollars per Bright Data request (estimate; check the Bright Data invoice)
let unlockerLastError = "";
let unlockerCalls = 0;
async function unlockedFetch(url, ms = 20000, extra = {}) {
  if (!HAS_UNLOCKER) return null;
  unlockerCalls += 1;
  addExtra(usageScope.getStore(), BD_REQUEST_PRICE);
  try {
    const res = await fetch("https://api.brightdata.com/request", {
      method: "POST",
      signal: AbortSignal.timeout(ms),
      headers: { Authorization: `Bearer ${process.env.BRIGHTDATA_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ zone: process.env.BRIGHTDATA_ZONE || "web_unlocker1", url, format: "raw", ...extra }),
    });
    if (!res.ok) { unlockerLastError = `HTTP ${res.status}: ${(await res.text()).slice(0, 80)}`; console.error(`brightdata ${unlockerLastError}`); return null; }
    return Buffer.from(await res.arrayBuffer());
  } catch (err) {
    unlockerLastError = err.name === "TimeoutError" ? "timed out" : String(err.message || err).slice(0, 80);
    console.error(`brightdata ${unlockerLastError}`);
    return null;
  }
}
async function unlockedHtml(url, ms = 20000) {
  const buf = await unlockedFetch(url, ms);
  return buf ? buf.toString("utf8").slice(0, 4_000_000) : "";
}

async function pageText(url, ms = 7000, max = 12000) {
  let u;
  try { u = new URL(url); } catch { return ""; }
  if (!/^https?:$/.test(u.protocol) || !isPublicHost(u)) return "";
  if (HAS_UNLOCKER && HARD_SHOPS.test(u.hostname) && !OPEN_SHOPS.test(u.hostname)) {
    // Big stores (Walmart, Total Wine, Target...): asked as a US shopper in text mode, which loads in
    // seconds where the plain page times out. One more try if the first comes back empty.
    const clean = u.href.replace(/[?#].*$/, "");
    for (let i = 0; i < 2; i++) {
      const buf = await unlockedFetch(clean, Math.max(ms, 14000), { country: "us", data_format: "markdown" });
      const text = buf ? buf.toString("utf8") : "";
      if (text.length > 300 && !/robot or human|access denied|verify you are human/i.test(text.slice(0, 600))) return text.slice(0, max);
    }
    return "";
  }
  // Blocked (401/403/429/503) or failed fetches are retried through Bright Data.
  const viaUnlocker = async () => { const html = await unlockedHtml(u.href, 10000); return html ? htmlToText(html).slice(0, max) : ""; };
  try {
    const res = await fetch(u, { signal: AbortSignal.timeout(ms), redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (compatible; WineBabeScanner/1.0)" } });
    if (!res.ok) return [401, 403, 429, 503].includes(res.status) ? viaUnlocker() : "";
    const text = htmlToText((await res.text()).slice(0, 2_000_000)).slice(0, max);
    if (text.length < 200 && /captcha|access denied|blocked|are you a robot|cloudflare/i.test(text)) return viaUnlocker();
    return text;
  } catch {
    return viaUnlocker();
  }
}

async function pdfText(base64) {
  try {
    const { extractText, getDocumentProxy } = await import("unpdf");
    const pdf = await getDocumentProxy(new Uint8Array(Buffer.from(base64, "base64")));
    // A long catalog or price list is read only at the front: reading hundreds
    // of pages stalls the whole scan, and a tech sheet is a page or two.
    if (pdf.numPages > 10) {
      const parts = [];
      for (let i = 1; i <= 6; i++) {
        const page = await pdf.getPage(i);
        const tc = await page.getTextContent();
        parts.push(tc.items.map((it) => it.str + (it.hasEOL ? "\n" : " ")).join(""));
      }
      return parts.join("\n").replace(/[ \t]+\n/g, "\n").slice(0, 15000);
    }
    const { text } = await extractText(pdf, { mergePages: true });
    return String(text || "").replace(/[ \t]+\n/g, "\n").slice(0, 15000);
  } catch (err) {
    console.error("[pdf text]", err.message);
    return "";
  }
}

// Tech sheet candidates from the fast routes: the product page links and the
// WordPress media search, run in parallel. No downloading here.
async function findTechCandidates(wine, pageUrl, siteUrl, diag = []) {
  let origin = "";
  try { origin = new URL(pageUrl || siteUrl).origin; } catch {}
  const t = Date.now();
  const timed = (label, p) => p.then((links) => { diag.push({ name: label, ms: Date.now() - t, outcome: `${links.filter((l) => /\.pdf/i.test(l.url)).length} pdf links` }); return links; });
  const lists = await Promise.all([
    pageUrl ? timed("sheet-page", findPageLinks(pageUrl).then((r) => r.links || [])) : Promise.resolve([]),
    ...(origin ? wineTerms(wine).map((term) => timed(`sheet-wp "${term}"`, wpMediaSearch(origin, term))) : []),
  ]);
  return lists.flat();
}

// ---------- certification check on the winery's own site ----------
// WordPress sites have a public site search. Look up the main certifier for
// the wine's country and read the page that mentions it. One request (plus one
// page) only: some winery sites block rapid repeat requests.

const CERTS_BY_COUNTRY = {
  italy: ["SQNPI", "Equalitas"], france: ["HVE", "Terra Vitis"], spain: ["Wineries for Climate Protection"],
  "united states": ["SIP Certified", "Lodi Rules"], usa: ["SIP Certified", "Lodi Rules"], us: ["SIP Certified", "Lodi Rules"],
  "new zealand": ["SWNZ"], australia: ["Sustainable Winegrowing Australia"], chile: ["Sustainable Wine of Chile"],
  "south africa": ["WIETA", "IPW"], germany: ["FairChoice"], austria: ["Nachhaltig Austria"], portugal: ["Sustainable Winegrowing"],
  argentina: ["Bodegas de Argentina sustentabilidad"],
};

async function certScan(siteUrl, country, diag) {
  let origin = "";
  try { origin = new URL(siteUrl).origin; } catch { return null; }
  const term = (CERTS_BY_COUNTRY[String(country || "").toLowerCase().trim()] || [])[0];
  if (!term || !isPublicHost(new URL(origin))) return null;
  const t = Date.now();
  const strip = (html) => String(html || "").replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/gi, " ").replace(/\s+/g, " ");
  try {
    // Pages first, then posts: the API returns the page text, so no page load
    // is needed (and anti bot screens on the pages themselves do not matter).
    for (const type of ["pages", "posts"]) {
      const u = new URL(`/wp-json/wp/v2/${type}`, origin);
      u.searchParams.set("search", term);
      u.searchParams.set("per_page", "5");
      u.searchParams.set("_fields", "link,content");
      const res = await fetch(u, { signal: AbortSignal.timeout(10000), headers: { "User-Agent": "Mozilla/5.0 (compatible; WineBabeScanner/1.0)", Accept: "application/json" } });
      const hits = res.ok ? await res.json().catch(() => null) : null;
      if (!Array.isArray(hits) || !hits.length) continue;
      const ordered = [...hits.filter((h) => /\/en\//.test(h.link)), ...hits.filter((h) => !/\/en\//.test(h.link))];
      for (const h of ordered) {
        const text = strip(h.content?.rendered);
        const i = text.toLowerCase().indexOf(term.toLowerCase());
        if (i < 0) continue;
        const snippet = text.slice(Math.max(0, i - 120), i + term.length + 120).trim();
        diag.push({ name: `cert "${term}"`, ms: Date.now() - t, outcome: `found on ${h.link}` });
        return { term, url: h.link, snippet };
      }
    }
    diag.push({ name: `cert "${term}"`, ms: Date.now() - t, outcome: "no hits" });
    return null;
  } catch (err) {
    diag.push({ name: `cert "${term}"`, ms: Date.now() - t, outcome: `error ${err.name}: ${String(err.cause?.code || err.message || "").slice(0, 80)}` });
    return null;
  }
}

// ---------- Barnivore (vegan) ----------
// Barnivore company pages are plain HTML: status (Vegan / Not Vegan / Some),
// date checked, and the company's own reply. Read them in code, not by model.

const URL_SCHEMA = {
  type: "object", additionalProperties: false, required: ["url"],
  properties: { url: { type: "string" } },
};
// The wine's color, from its style, grapes and name.
const RED_GRAPES = /\b(red|rouge|rosso|tinto|tinta|rot|pinot noir|gamay|beaujolais|cabernet|merlot|syrah|shiraz|malbec|zinfandel|primitivo|sangiovese|chianti|nebbiolo|barolo|barbaresco|barbera|dolcetto|tempranillo|rioja|grenache|garnacha|mourv[eè]dre|carm[eé]n[eè]re|petite sirah|montepulciano|valpolicella|amarone|lambrusco|aglianico|nero d.avola|bordeaux|burgundy red|c[oô]tes du rh[oô]ne|ch[aâ]teauneuf|red blend)\b/i;
function wineColor(w) {
  const t = `${w.style} ${w.name} ${w.grapes}`.toLowerCase();
  if (/ros[eé]|rosato|rosado|blush/.test(t)) return "rosé";
  if (/sparkl|spumante|champagne|cava|cr[eé]mant|prosecco|franciacorta|sekt|brut|frizzante|mousseux/.test(t)) return "sparkling";
  if (/\bwhite\b|blanc|bianco|blanco|chardonnay|sauvignon blanc|pinot gri|riesling|moscato|viognier|chenin|albari|verdejo|gew[uü]rz/.test(t)) return "white";
  if (RED_GRAPES.test(t)) return "red";
  return "";
}
// Reads a winery's answer that depends on color, e.g. "Only our red wines
// are vegan", against this wine. Returns { status, color } or null.
function veganByColor(quote, w) {
  const q = String(quote || "").toLowerCase().replace(/ros[eé]/g, "rose");
  const color = wineColor(w);
  if (!q || !color) return null;
  const c = color === "rosé" ? "rose" : color;
  const words = "(red|white|rose|sparkling)";
  let m = q.match(new RegExp(`only (?:our |the |all )?(?:${words}(?: and ${words})?) wines? (?:are|is)? ?(?:suitable for vegans|vegan)`));
  if (m) { const ok = [m[1], m[2]].filter(Boolean); return { status: ok.includes(c) ? "pass" : "fail", color }; }
  m = q.match(new RegExp(`(?:all )?(?:our |the )?${words} wines? (?:are|is) (not |never )?(?:suitable for vegans|vegan)`));
  if (m && m[1] === c) return { status: m[2] ? "fail" : "pass", color };
  return null;
}

// Hand harvesting in its many wordings (manual harvest is the same thing).
const HAND_HARVEST_RE = /hand[\s-]*(harvest\w*|pick\w*|pick(ed)? by hand|select\w*)|harvest\w* by hand|picked by hand|manual(ly)?[\s-]+(\w+[\s-]+){0,2}?(harvest\w*|pick\w*)|manual(ly)?(harvest\w*|pick\w*)|harvest\w*:?\s*(\w+\s){0,2}manual(ly)?|harvested manually|vendanges? manuelles?|vendang\w* (à|a) la main|vendemmia (manuale|a mano)|raccolta (manuale|a mano)|vendemmiat\w* a mano|cosecha manual|vendimia manual|handlese|handgelesen|colheita manual/i;

// "Made with organic grapes" and similar organic wording on a label or page.
const LABEL_ORGANIC_RE = /made with (?:100% )?(?:certified )?organic grapes|(?:100% )?organic grapes|organic wine|usda organic|certified organic|vin biologique|vino biologico|vino da uve biologiche/i;
// A winery's vegan answer that covers only its wines made with organic grapes
// ("All Bonterra wines made with organic grapes are vegan friendly"):
// vegan for a wine that is made with organic grapes.
const VEGAN_IF_ORGANIC = /\b(?:all|every|any|our)\b[^.]{0,80}?\bmade with (?:100% )?(?:certified )?organic grapes\b[^.]{0,80}?\bvegan/i;
function veganByOrganic(quote, organic) {
  const q = String(quote || "").replace(/[\u2010-\u2015]/g, "-");
  return organic && VEGAN_IF_ORGANIC.test(q) ? { status: "pass" } : null;
}

const BARNIVORE_FIND_SYSTEM = `Find the producer's company page on barnivore.com, fast. Run exactly one web search: barnivore <producer>. Return the barnivore.com page url for that producer (paths like /wine/1234/name or /products/1234-name), or "" if there is none.`;

async function readBarnivore(url) {
  let u;
  try { u = new URL(url); } catch { return { error: "bad url" }; }
  if (!/(^|\.)barnivore\.com$/.test(u.hostname)) return { error: "not barnivore" };
  try {
    const res = await fetch(u, { signal: AbortSignal.timeout(6000), headers: { "User-Agent": "Mozilla/5.0 (compatible; WineBabeScanner/1.0)" } });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const text = (await res.text())
      .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/&#39;|&rsquo;|’/g, "'").replace(/&amp;/g, "&").replace(/&[a-z#0-9]+;/gi, " ")
      .replace(/\s+/g, " ");
    const head = text.slice(0, 1500);
    const status = /\bNot Vegan\b/i.test(head) ? "fail" : /\bSome\b[^.]{0,40}\bvegan\b/i.test(head) || /\bUnknown\b/.test(head) ? "unknown" : /\bVegan\b/.test(head) ? "pass" : "unknown";
    const checked = (head.match(/Checked[^()]{0,40}\(([^)]+)\)/) || [])[1] || "";
    // The company's reply: take the sentence that explains the status
    // (fining agent, animal products, "not vegan"), not a polite opening.
    const reply = text.match(/(?:email|letter|phone|message)\s*\(([^)]+)\)\s*"([^"]{10,2000})"/i) || [];
    const sentences = String(reply[2] || "").split(/(?<=[.!?])\s+/);
    const key = /vegan|animal|casein|milk|egg|albumin|gelatin|isinglass|fish|chitosan|pea|bentonite|fining|protein/i;
    const quote = (sentences.find((x) => key.test(x)) || sentences[0] || "").slice(0, 240);
    return { status, as_of: reply[1] || checked, quote, url: u.href };
  } catch (err) {
    return { error: err.name };
  }
}

// ---------- certification and claim recognizer ----------
// Finds non GMO and organic wording (English, French, Italian, Spanish,
// German), organic logos, and EU organic control body codes (IT-BIO-006,
// FR-BIO-01...) in label marks, tech sheets and winery pages. A control body
// code on its own is not proof that a wine is certified organic; it only
// counts together with organic wording or the EU / AB logo.

const NON_GMO_RE = /\b(non[\s-]?gmo|gmo[\s-]?free|free from gmos?|no gmos?|sans ogm|non ogm|senza ogm|privo di ogm|no ogm|sin ogm|libre de ogm|ohne gentechnik|gentechnikfrei)\b|non deriva da organismi geneticamente modificati|not derived from genetically modified|n'est pas issu d'organismes g[eé]n[eé]tiquement modifi[eé]s/i;
const ORGANIC_RE = /\b(certified organic|organic wine|organic grapes|organically grown|made with organic grapes|vino biologico|vini biologici|uve biologiche|agricoltura biologica|da agricoltura biologica|certificato biologico|vin biologique|vins biologiques|raisins biologiques|agriculture biologique|issu de l'agriculture biologique|vino ecol[oó]gico|uvas ecol[oó]gicas|agricultura ecol[oó]gica|[oö]kologischer anbau|bio[\s-]?wein|demeter|biodynamic|biodinamic[oa]|biodynamie)\b/i;
const ORGANIC_LOGO_RE = /\b(euro[\s-]?leaf|eu organic|eu[\s-]?bio|organic leaf|ab logo|agriculture biologique logo|logo ab|usda organic|demeter)\b/i;
const CONTROL_CODE_RE = /\b([A-Z]{2})[\s-](BIO|ÖKO|OKO|ECO|EKO|ORG|ORGANIC|BIO-OKO)[\s-](\d{2,3})\b/g;

function findMarks(text) {
  const t = String(text || "");
  // Just the matched phrase, so details read cleanly ("NO OGM").
  const snippet = (re) => {
    const m = t.match(re);
    return m ? m[0].replace(/\s+/g, " ").trim() : "";
  };
  // An organic phrase right after a negation ("we are not certified
  // organic", "non certifié bio") is a verified negative, not an organic claim.
  const affirmed = (re) => {
    const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
    for (const m of t.matchAll(g)) {
      const before = t.slice(Math.max(0, m.index - 30), m.index);
      if (!/\b(not|no|non|never|nor|isn'?t|aren'?t|without|pas|senza|sin|kein\w*)\b[^.;]{0,25}$/i.test(before)) return m[0].replace(/\s+/g, " ").trim();
    }
    return "";
  };
  const codes = [...new Set([...t.matchAll(CONTROL_CODE_RE)].map((m) => `${m[1]}-${m[2]}-${m[3]}`.toUpperCase()))];
  return {
    nonGmo: snippet(NON_GMO_RE),
    organic: affirmed(ORGANIC_RE),
    bioWord: snippet(/\b(bio|biologico|biologique|organic)\b/i),
    organicLogo: snippet(ORGANIC_LOGO_RE),
    codes,
  };
}

// Turns marks found in one source into checklist findings.
function marksToChecks(marks, source) {
  const out = [];
  const base = { scope: source.scope || "this_wine", as_of: "", source_url: source.url || "" };
  if (marks.nonGmo) {
    out.push({ ...base, id: "non_gmo", status: "pass", evidence: "winery", detail: `${source.label} says "${marks.nonGmo}".` });
  }
  const codeNote = marks.codes.length ? ` Control body code ${marks.codes.join(", ")}.` : "";
  // On the bottle label an EU control body code is itself the certification
  // mark: EU rules require it on certified organic products and forbid it on
  // others. On a web page or sheet it needs organic wording or the logo too.
  const labelCode = source.label === "Label" && marks.codes.length;
  if (marks.organicLogo || labelCode || (marks.organic && marks.codes.length)) {
    // Logo, label code, or organic wording with a control body code.
    out.push({ ...base, id: "organic", status: "pass", evidence: "certified", detail: `${source.label}: ${marks.organicLogo ? `organic certification mark (${marks.organicLogo})` : marks.organic ? `"${marks.organic}"` : "EU organic control body code"}.${codeNote}` });
    out.push({ ...base, id: "certifications", status: "pass", evidence: "certified", detail: `${source.label}: EU organic certification.${codeNote}` });
  } else if (marks.organic) {
    out.push({ ...base, id: "organic", status: "pass", evidence: "winery", detail: `${source.label} says "${marks.organic}".` });
  } else if (source.label === "Label" && marks.bioWord) {
    // "Bio" printed on the bottle is the producer's organic claim (in the EU
    // the word is legally reserved for organic products).
    out.push({ ...base, id: "organic", status: "pass", evidence: "winery", detail: `Label says "${marks.bioWord}" (organic claim).` });
  }
  // A code alone on a web page or sheet is not a pass: it may cover other wines.
  return out;
}

// ---------- EU e-label (ingredients and nutrition) ----------
// Wine produced from 8 December 2023 for sale in the EU must declare its
// ingredients and a nutrition panel, usually through an "e-label" page behind
// a QR code on the bottle. So even when the winery publishes nothing, the
// e-label, or the European distributors and shops that sell the wine, do.
// Routes: read the QR code in the label photo; search where the wine is sold
// in Europe (in the producer's language); read the pages found.

// Decode a QR code from a JPEG photo. Tries the whole photo, then the area
// the vision step pointed at (enlarged), then overlapping tiles, since a QR
// code on a back label is often small in a phone photo.
let qrLastError = "";
// Loaded with import() like the SDK: plain require() is not bundled on Netlify.
let qrLibs = null;
async function loadQrLibs() {
  if (!qrLibs) {
    const [jpegMod, jsqrMod] = await Promise.all([import("jpeg-js"), import("jsqr")]);
    qrLibs = { jpeg: jpegMod.default || jpegMod, jsqr: jsqrMod.default || jsqrMod };
  }
  return qrLibs;
}

async function decodeQr(base64, box) {
  try {
    const { jpeg, jsqr: jsqrMod } = await loadQrLibs();
    const jsQR = jsqrMod.default || jsqrMod;
    const img = jpeg.decode(Buffer.from(base64, "base64"), { useTArray: true, maxMemoryUsageInMB: 1024 });
    const crop = (x0, y0, w0, h0, scale = 1) => {
      const x = Math.max(0, Math.floor(x0)), y = Math.max(0, Math.floor(y0));
      const w = Math.min(img.width - x, Math.floor(w0)), h = Math.min(img.height - y, Math.floor(h0));
      if (w < 40 || h < 40) return null;
      const W = Math.floor(w * scale), H = Math.floor(h * scale);
      const out = new Uint8ClampedArray(W * H * 4);
      for (let j = 0; j < H; j++) {
        const sy = y + Math.floor(j / scale);
        for (let i = 0; i < W; i++) {
          const si = ((sy * img.width) + x + Math.floor(i / scale)) * 4, di = (j * W + i) * 4;
          out[di] = img.data[si]; out[di + 1] = img.data[si + 1]; out[di + 2] = img.data[si + 2]; out[di + 3] = 255;
        }
      }
      return { data: out, width: W, height: H };
    };
    const tryOne = (c) => {
      if (!c) return "";
      const code = jsQR(c.data, c.width, c.height, { inversionAttempts: "attemptBoth" });
      return code?.data ? code.data.trim() : "";
    };
    // A very large photo is scanned at reduced size: full size takes minutes and stalls the scan.
    const px0 = img.width * img.height;
    const attempts = [px0 > 3_000_000 ? () => tryOne(crop(0, 0, img.width, img.height, Math.sqrt(3_000_000 / px0))) : () => tryOne({ data: img.data, width: img.width, height: img.height })];
    if (box && box.w > 0 && box.h > 0) {
      const px = box.x * img.width, py = box.y * img.height, pw = box.w * img.width, ph = box.h * img.height;
      const pad = Math.max(pw, ph) * 0.35;
      const side = Math.max(pw, ph) + 2 * pad;
      const scale = side < 500 ? Math.min(3, 600 / side) : 1;
      attempts.push(() => tryOne(crop(px - pad, py - pad, pw + 2 * pad, ph + 2 * pad, scale)));
    }
    for (const n of [2, 3]) {
      const tw = img.width / n * 1.4, th = img.height / n * 1.4;
      for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
        attempts.push(() => tryOne(crop(c * img.width / n - tw * 0.14, r * img.height / n - th * 0.14, tw, th, tw < 700 ? 1.5 : 1)));
      }
    }
    for (const run of attempts) {
      const data = run();
      if (data) return data;
    }
    return "";
  } catch (err) {
    qrLastError = String(err?.message || err).slice(0, 120);
    return "";
  }
}

const EU_COUNTRIES = /italy|italia|france|spain|españa|portugal|germany|deutschland|austria|greece|hungary|slovenia|croatia|romania|bulgaria|czech|slovakia|luxembourg|belgium|netherlands|cyprus|malta/i;

const EU_SEARCH_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["pages", "snippet_sugar"],
  properties: {
    snippet_sugar: {
      type: "array",
      description: "Sugar figures for this exact wine seen in the search results themselves (titles, snippets).",
      items: {
        type: "object", additionalProperties: false, required: ["url", "kind", "sugars_original", "vintage"],
        properties: { url: str, kind: { type: "string", enum: ["elabel", "winery", "consortium", "distributor", "retailer", "other"] }, sugars_original: str, vintage: str },
      },
    },
    pages: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["url", "kind"],
        properties: { url: str, kind: { type: "string", enum: ["elabel", "winery", "consortium", "distributor", "retailer", "other"] } },
      },
    },
  },
};

// EU wine labelling (Reg. 2021/2117) applies to wine produced from
// 8 December 2023. Vintage is a guide only: the production date decides.
function euApplicability(w) {
  const eu = EU_COUNTRIES.test(String(w.country || "")) || /\b(doc|docg|igt|aoc|aop|igp|do|doca)\b/i.test(`${w.name} ${w.region}`);
  const year = Number(String(w.vintage || "").match(/(19|20)\d{2}/)?.[0] || 0);
  if (!eu) return { applicable: false, note: "Not an EU wine." };
  if (!year) return { applicable: true, note: "Non vintage: applies if produced from 8 December 2023." };
  if (year >= 2024) return { applicable: true, note: `${year} vintage: produced after 8 December 2023.` };
  if (year === 2023) return { applicable: true, note: "2023 vintage: applies only if produced from 8 December 2023." };
  return { applicable: false, note: `${year} vintage: produced before the EU rule (8 December 2023).` };
}

const euQueryLanguage = (w) => {
  const c = String(w.country || "").toLowerCase();
  if (/ital/.test(c)) return "it";
  if (/fran/.test(c)) return "fr";
  if (/spain|españa/.test(c)) return "es";
  if (/portugal/.test(c)) return "pt";
  if (/germ|deutsch|austria/.test(c)) return "de";
  return "en";
};

// Three searches run in parallel, each with two exact queries.
// Search terms per language (Step 2 of the e-label spec).
const EU_TERMS = {
  it: { label: "etichetta digitale", elabel: "etichetta elettronica", ingr: "ingredienti", nutri: "valori nutrizionali", sugar: "zuccheri", decl: "dichiarazione nutrizionale", qr: "QR code vino", buy: "acquista" },
  fr: { label: "étiquette électronique", elabel: "e-étiquette", ingr: "ingrédients", nutri: "valeurs nutritionnelles", sugar: "sucres", decl: "déclaration nutritionnelle", qr: "QR code vin", buy: "acheter" },
  es: { label: "etiqueta electrónica", elabel: "e-label", ingr: "ingredientes", nutri: "información nutricional", sugar: "azúcares", decl: "declaración nutricional", qr: "código QR vino", buy: "comprar" },
  pt: { label: "rótulo eletrónico", elabel: "e-label", ingr: "ingredientes", nutri: "declaração nutricional", sugar: "açúcares", decl: "informação nutricional", qr: "código QR vinho", buy: "comprar" },
  de: { label: "E-Label", elabel: "elektronisches Etikett", ingr: "Zutaten", nutri: "Nährwerte", sugar: "Zucker", decl: "Nährwertdeklaration", qr: "QR-Code Wein", buy: "kaufen" },
  en: { label: "e-label", elabel: "electronic label", ingr: "ingredients", nutri: "nutrition declaration", sugar: "of which sugars", decl: "nutrition information", qr: "wine QR code", buy: "buy" },
};

// Round 1: winery pages, e-label platforms, European shops, identifiers.
// Round 2 (only when round 1 finds nothing): alternative names and more shops.
function euSearchPlans(w, ean, round = 1) {
  const name = brandAndName(w);
  const vin = /^(19|20)\d{2}$/.test(String(w.vintage || "")) ? ` ${w.vintage}` : "";
  const cls = (String(`${w.name} ${w.region}`).match(/\b(DOCG|DOC|IGT|AOC|AOP|IGP|DOCa|DO)\b/i) || [])[0] || "";
  const t = EU_TERMS[euQueryLanguage(w)];
  const en = EU_TERMS.en;
  const bare = `${w.producer || ""} ${String(w.name || "").replace(/\b(DOCG|DOC|IGT|AOC|AOP|IGP|DOCa|DO)\b/gi, "")}`.replace(/\s+/g, " ").trim();
  if (round === 2) {
    return [
      { name: "eu-search-alt", queries: [`${bare} ${t.ingr} ${t.nutri}`, `${bare} ${en.label} ${en.ingr}`] },
      { name: "eu-search-shops-2", queries: [`${bare}${vin} ${t.buy} ${t.sugar}`, `${bare}${vin} Nährwertangaben davon Zucker`] },
    ];
  }
  return [
    { name: "eu-search-winery", queries: [`${name}${vin} ${t.label} ${t.ingr}`, `${name} ${t.decl} ${t.sugar}`] },
    { name: "eu-search-elabel", queries: [`${name}${vin} u-label`, `${name} e-label scantrust OR "e-label.eu" OR "${t.elabel}"`] },
    { name: "eu-search-shops", queries: [`${name}${vin} ${t.nutri} ${t.sugar}`, `${name}${vin} ${en.decl} ${en.sugar}`] },
    {
      name: "eu-search-ids",
      queries: ean
        ? [`${ean}`, `${ean} ${t.ingr}`]
        : [`${name}${vin} ${cls} ${w.grapes || ""} ${t.qr}`.replace(/\s+/g, " ").trim(), `${name} scheda tecnica OR "fiche technique" OR "technical sheet" pdf ${t.sugar}`],
    },
  ];
}

const euSearchSystem = (w, queries) => `You find a wine's EU ingredient and nutrition declaration for the Wine Babe app, fast.
EU law requires wine made from 8 December 2023 to declare ingredients and nutrition (energy, carbohydrates, of which sugars, per 100 ml), usually on an e-label behind the bottle's QR code (U-label / u-label.com, Scantrust, E-label.eu, wine-id, ilabel, winelabel, qr.wine and other providers). European distributors, importers and online wine shops (Italy, France, Germany, Austria, Netherlands...) often repeat it, as do tech sheet PDFs.
Wine: ${wineLine(w)}.
Run these web searches, exactly as written, one after the other:
${queries.map((q, i) => `${i + 1}. ${q}`).join("\n")}
Also, if a search result's own text already shows a sugar figure for this exact wine (e.g. "Zuccheri 0,4 g", "davon Zucker <0,5 g", "Restzucker 3 g/l"), list it in snippet_sugar exactly as printed, with its url, kind and the vintage shown (or "").
Only nutritional e-labels and nutrition declarations count, not recycling / environmental label pages or winery marketing pages. Never mix in a different vintage or a similarly named wine.
Return up to 5 result pages or PDFs that show this exact wine (and vintage, when shown) with ingredients or a nutrition declaration: e-label pages first, then the winery, then European distributors and shops. Skip US shops. Tag each elabel, winery, consortium (the official appellation body, e.g. Consorzio DOC delle Venezie), distributor, retailer or other.`;

const EU_FACTS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["found", "energy_kcal_100ml", "energy_original", "carbs_100ml", "carbs_original", "sugars_100ml", "sugars_kind", "sugars_original", "abv", "ingredients", "allergens", "vintage", "bottle_size", "is_official_elabel", "source_url"],
  properties: {
    found: { type: "boolean" },
    energy_kcal_100ml: { type: ["number", "null"] },
    carbs_100ml: { type: ["number", "null"] },
    sugars_100ml: { type: ["number", "null"] },
    sugars_kind: { type: "string", enum: ["total_sugars", "residual_sugar", "none"] },
    sugars_original: str,
    energy_original: str,
    carbs_original: str,
    bottle_size: str,
    is_official_elabel: { type: "boolean", description: "True only when source_url is the producer's official nutritional e-label page for this wine." },
    abv: { type: ["number", "null"] },
    ingredients: { type: "array", items: str },
    allergens: { type: "array", items: str },
    vintage: str,
    source_url: str,
  },
};

const EU_READ_SYSTEM = `You read a wine's EU ingredient and nutrition declaration (an e-label, winery page, tech sheet or a shop page repeating it) for the Wine Babe app.
Use only the page text given, and only figures for this exact wine. If several pages are given, use the most authoritative one that has a sugar figure (e-label, then winery, then distributor, then shop) and report its url as source_url.
Sugar terms: Italian "zuccheri", "di cui zuccheri", "zuccheri residui"; French "sucres", "dont sucres", "sucres résiduels"; German "Zucker", "davon Zucker", "Restzucker"; Spanish "azúcares", "de los cuales azúcares"; English "sugars", "of which sugars", "residual sugar". Carbohydrates: carboidrati, glucides, Kohlenhydrate, hidratos de carbono.
Nutrition panels are per 100 ml (blocks titled e.g. "Allergens & Nutrition", "Nutritional information per 100 ml", "Nährwertangaben", "Valori nutrizionali", "Déclaration nutritionnelle"). sugars_100ml: the "of which sugars" figure per 100 ml (sugars_kind "total_sugars"); if the page only gives residual sugar in g/L, divide by 10 and use sugars_kind "residual_sugar". A figure per bottle ("Sugar content: 11g/750ML") is grams divided by 7.5 per 100 ml (11 g / 750 ml = 1.47 g per 100 ml); never read it as g/L. When the winery's own page and a shop give different figures, use the winery's. "<0.5 g" means 0.4. sugars_original: the value and unit exactly as printed (e.g. "0,4 g / 100 ml", "<0.5 g", "3 g/l zuccheri residui"). Energy in kcal (kJ / 4.184 if only kJ).
Ingredients in the order listed, translated to plain English, keeping the category (e.g. "Grapes", "Rectified concentrated grape must", "Acidity regulator: tartaric acid", "Preservative: sulphites"). Allergens as declared, including lines like "Allergens: contains sulphites" or "Contiene solfiti" (→ "Sulphites").
vintage: the vintage shown on the source for this wine, else "". bottle_size as shown (e.g. "0.75 l"), else "". energy_original and carbs_original: exactly as printed (e.g. "311 kJ / 74 kcal", "1,3 g"). Carbohydrates and sugars are different figures: never copy one into the other. Total sugars and residual sugar are different unless the source says so.
is_official_elabel: true only for the producer's official nutritional e-label page (often on an e-label platform, reached from the bottle's QR code), not a shop or a tech sheet.
Never invent a value. Never use a figure for another vintage or a similarly named wine as if it were this one.
Only this exact wine: a page for a different line or classification of the same brand (e.g. a "Collection IGT" when the wine is the DOC, a Riserva, another color) does not count.
If no page has a declaration for this wine: found false, nulls, sugars_kind "none", empty lists.`;

// Map an EU ingredient list onto checklist items.
// Map an EU ingredient list onto checklist items. Only what the list says
// counts: an ingredient missing from a source is not proof it was not used,
// so nothing passes just because something is absent.
function ingredientChecks(facts, evidence = "winery") {
  const list = facts.ingredients || [];
  const text = list.join(" | ").toLowerCase();
  const allergens = (facts.allergens || []).join(" ").toLowerCase();
  const base = { scope: "this_wine", as_of: facts.vintage || "", source_url: facts.source_url || "" };
  const out = [];
  if (!list.length && !allergens) return out;
  const addedSugar = list.filter((x) => /sucrose|sugar|saccharose|zucchero|sucre|azúcar|concentrated (grape )?must|mosto concentrato|moût concentré|dosage|liqueur|tirage|expedition/i.test(x));
  // "No added sugar" is decided by the sugar profile (buildSugarProfile).
  const concentrate = list.filter((x) => /concentrated (grape )?must|mosto concentrato|moût concentré|mosto concentrado/i.test(x));
  if (concentrate.length) out.push({ ...base, id: "no_concentrates", status: "fail", evidence, detail: `EU label lists ${concentrate.join(", ")}.` });
  const basic = /^(grapes?|uve|raisins?|uva|wine|organic grapes|sulph|sulfi|preservative: (sulph|sulfi)|antioxidant: (sulph|sulfi)|acidity regulator: tartaric|tartaric|packaging gas|nitrogen|argon|carbon dioxide|protective atmosphere|yeast)/i;
  const extra = list.filter((x) => !basic.test(x.trim()) && !addedSugar.includes(x));
  if (extra.length) out.push({ ...base, id: "no_unnecessary_additives", status: "fail", evidence, detail: `EU label lists additives: ${extra.slice(0, 6).join(", ")}.` });
  if (/\b(egg|albumin|lysozyme|milk|casein|lactose|fish|isinglass|gelatin)\b/.test(`${text} ${allergens}`)) {
    out.push({ ...base, id: "vegan", status: "fail", evidence, detail: `EU label declares animal derived ${/(egg|albumin|lysozyme)/.test(`${text} ${allergens}`) ? "egg" : /(milk|casein|lactose)/.test(`${text} ${allergens}`) ? "milk" : "fish"} products.` });
  }
  if (/sulph|sulfi|solfit/i.test(`${text} ${allergens}`)) out.push({ ...base, id: "sulfites", status: "pass", evidence, detail: "EU label declares sulphites." });
  if (/flavou?r|aroma(?!tic)/i.test(text)) out.push({ ...base, id: "no_artificial_flavors", status: "fail", evidence, detail: "EU label lists a flavouring." });
  if (/colou?r|caramel|\be1\d\d\b/i.test(text)) out.push({ ...base, id: "no_artificial_colors", status: "fail", evidence, detail: "EU label lists a colouring." });
  return out;
}

// What a QR code on the bottle leads to: only nutritional e-labels count.
function qrType(text) {
  const t = String(text || "");
  if (/kcal|\bkj\b|valori nutrizionali|valeurs nutritionnelles|nährwert|nutrition|zuccheri|sucres|zucker|ingredi|zutaten/i.test(t)) return "nutrition";
  if (/raccolta differenziata|smaltimento|conai|junker|recycl|tri s[eé]lectif|triman|entsorgung|riciclo|etichetta ambientale/i.test(t)) return "environmental";
  return t ? "marketing" : "unreadable";
}

// Reads total / free SO2 and sugar from tech sheet text without the model.
// Handles "Label .... value" on one line and the two-column layout where a
// block of labels is followed by a block of values in the same order.
const SHEET_LABELS = [
  { key: "so2_total", re: /total\s+(sulphur|sulfur)\s+dioxide|total\s+so2|so2\s+tot|anidride\s+solforosa\s+totale|solforosa\s+totale|so2\s+totale|anhydride\s+sulfureux\s+total|so2\s+total|gesamte\s+schweflige|schwefeldioxid\s+gesamt|anh[ií]drido\s+sulfuroso\s+total/i },
  { key: "so2_free", re: /free\s+(sulphur|sulfur)\s+dioxide|free\s+so2|solforosa\s+libera|so2\s+libera|so2\s+libre|anhydride\s+sulfureux\s+libre|freie\s+schweflige|sulfuroso\s+libre/i },
  { key: "rs", re: /residual\s+sugar|sugars?\s*\(glucose|^sugars?\b|zuccheri(\s+residui)?|sucres?\s+r[eé]siduels?|restzucker|az[uú]car\s+residual/i },
  { key: "dosage", re: /^(dosage|dosaggio|liqueur d'?exp)/i },
  { key: "other", re: /^(ph|total\s+acidity|volatile\s+acidity|acidit[aà]|net\s+dry\s+extract|estratto|pressure|pressione|alcohol|alcool|density)/i },
];
const NUM = /^\s*(\d+(?:[.,]\d+)?)(?:\s*[-–]\s*(\d+(?:[.,]\d+)?))?\s*(mg\/l|g\/l|%|bar)?\s*$/i;
const toNum = (m) => { const a = parseFloat(m[1].replace(",", ".")); const b = m[2] ? parseFloat(m[2].replace(",", ".")) : null; return { value: b != null ? Math.max(a, b) : a, text: m[0].trim() }; };

function sheetNumbers(text) {
  const lines = String(text || "").split(/\n/).map((l) => l.trim()).filter(Boolean);
  const out = {};
  const keyOf = (l) => (SHEET_LABELS.find((x) => x.re.test(l)) || {}).key;
  // 1. same line: "Total sulphur dioxide mg/l 145" or "SO2 totale: 130-145 mg/l"
  for (const l of lines) {
    const k = keyOf(l);
    if (!k || k === "other" || out[k]) continue;
    const m = l.match(/(\d+(?:[.,]\d+)?)(?:\s*[-–]\s*(\d+(?:[.,]\d+)?))?\s*(mg\/l|g\/l)?\s*$/i);
    if (m && !/\b(19|20)\d{2}\b/.test(m[0]) && /[a-z]/i.test(l.slice(0, l.length - m[0].length))) out[k] = toNum(m);
  }
  // 2. label block followed by a value block of the same length
  for (let i = 0; i < lines.length; i++) {
    if (!keyOf(lines[i])) continue;
    let j = i;
    while (j < lines.length && keyOf(lines[j]) && !NUM.test(lines[j])) j++;
    const labels = lines.slice(i, j);
    if (labels.length < 3) { i = j; continue; }
    // find the next run of numeric-only lines at least as long
    for (let k = j; k < lines.length; k++) {
      let e = k;
      while (e < lines.length && NUM.test(lines[e])) e++;
      if (e - k >= labels.length) {
        labels.forEach((lab, idx) => {
          const key = keyOf(lab);
          if (key && key !== "other" && !out[key]) out[key] = toNum(lines[k + idx].match(NUM));
        });
        break;
      }
      k = e;
    }
    i = j;
  }
  // 3. a run of "Label:" lines with the values as a run of the same length
  //    just before or after it (e.g. Varietal: / Alcohol: / RS: / TA:).
  const colonKey = (l) => (/^(rs|r\.s\.)\s*:?$/i.test(l) ? "rs" : keyOf(l.replace(/:\s*$/, "")));
  const per100 = (v) => {
    const m = String(v).match(/(\d+(?:[.,]\d+)?)\s*(?:g|mg)?\s*(\/\s*100\s*m?l|g\/l|mg\/l)?/i);
    if (!m) return null;
    let val = Number(m[1].replace(",", "."));
    if (m[2] && /100/.test(m[2])) val *= 10;
    return { value: Math.round(val * 100) / 100, text: String(v).trim() };
  };
  for (let i = 0; i < lines.length; i++) {
    if (!/:\s*$/.test(lines[i])) continue;
    let j = i;
    while (j < lines.length && /:\s*$/.test(lines[j]) && lines[j].length < 40) j++;
    const labels = lines.slice(i, j);
    if (labels.length >= 3) {
      // Only labels up to the last one we read matter (long wrapped text
      // values like Aromas come later and would shift the count).
      const want = labels.map((l) => colonKey(l)).map((k, idx) => ({ k, idx, lab: labels[idx] }));
      const lastNum = Math.max(...want.filter((w) => (w.k && w.k !== "other") || /alcohol|abv|ph\b|ta\b|acid/i.test(w.lab)).map((w) => w.idx), -1);
      if (lastNum >= 0) {
        const L = lastNum + 1;
        const fits = (start) => {
          if (start < 0 || start + L > lines.length) return -1;
          const vals = lines.slice(start, start + L);
          if (vals.some((v) => /:\s*$/.test(v))) return -1;
          let sc = 0;
          for (let x = 0; x < L; x++) {
            const lab = labels[x], v = vals[x];
            if (/alcohol|abv/i.test(lab)) sc += /%/.test(v) ? 2 : -2;
            else if ((want[x].k && want[x].k !== "other") || /\bph\b|\bta\b|acid/i.test(lab)) sc += /\d/.test(v) ? 1 : -2;
            else sc += /\d/.test(v) ? -1 : 0.5;
          }
          return sc;
        };
        const starts = [];
        for (let st = i - labels.length - 8; st <= i - L; st++) starts.push(st);
        for (let st = j; st <= j + 3; st++) starts.push(st);
        const best = starts.map((st) => ({ st, sc: fits(st) })).sort((a, b) => b.sc - a.sc)[0];
        if (best && best.sc >= 2) {
          for (let x = 0; x < L; x++) {
            const key = want[x].k;
            if (!key || key === "other" || out[key]) continue;
            const v = per100(lines[best.st + x]);
            if (v) out[key] = v;
          }
        }
      }
    }
    i = j;
  }
  // Sugar written per 100 ml ("RS 0.93g/100mL"): convert to g/L.
  if (!out.rs) {
    const m = String(text || "").match(/(?:\bRS\b|residual\s+sugar)\s*:?\s*([\d]+(?:[.,]\d+)?)\s*g\s*\/\s*100\s*m?l/i);
    if (m) { const v = Number(m[1].replace(",", ".")) * 10; if (v >= 0 && v < 300) out.rs = { value: Math.round(v * 10) / 10, text: `${m[1]} g/100 ml (${Math.round(v * 10) / 10} g/L)` }; }
  }
  return out;
}

// ---------- sugar in winemaking ----------
// Keeps four things apart:
//   residual    sugar left in the finished bottle (scored by the < 1 g standard)
//   fermentation sugar used up by yeast, e.g. tirage for the second fermentation (neutral)
//   dosage      sugar added after the second fermentation to sweeten sparkling wine
//   sweetening  any other sugar or sweetener added to sweeten the finished wine
// "No added sugar" only passes on an explicit producer statement; it fails only
// on verified dosage or sweetening. Low residual sugar or zero dosage never
// makes it pass, and missing information is "Not verified".

const SUGAR_TERMS = {
  dosage: /dosage|dosaggio|liqueur d['’ ]?\s*exp[eé]dition|exp[eé]dition liqueur|sciroppo di dosaggio|versanddosage/i,
  tirage: /tirage|tiraggio|liqueur de tirage|sciroppo di tiraggio|fülldosage|prise de mousse/i,
  plainSugar: /^(sugar|sucrose|saccharose|zucchero|sucre|az[uú]car|zucker|cane sugar|beet sugar)$/i,
  concentrate: /concentrated (grape )?must|mosto concentrato|mo[uû]t concentr[eé]|mosto concentrado|traubenmost.?konzentrat/i,
  sweetener: /sweeten|dolcific|édulcor|edulcor|süßstoff|sucralose|aspartame|stevia|acesulfame|saccharin/i,
};

// EU sparkling sweetness terms (residual sugar, g/L). They describe the
// finished wine, not how it got there: sweetness can come from dosage or from
// stopping fermentation early, so a term informs but does not verify dosage.
const SPARKLING_TERMS = [
  { re: /brut nature|pas dos[eé]|dosaggio zero|dosage zero|non dos[eé]|brut zero/i, label: "Brut Nature", range: "under 3 g/L" },
  { re: /extra brut/i, label: "Extra Brut", range: "0 to 6 g/L" },
  { re: /extra dry|extra sec|extra seco/i, label: "Extra Dry", range: "12 to 17 g/L" },
  { re: /demi[\s-]?sec|semi[\s-]?secco|semiseco|halbtrocken/i, label: "Demi-Sec", range: "32 to 50 g/L" },
  { re: /\bbrut\b/i, label: "Brut", range: "under 12 g/L" },
  { re: /\b(dry|sec|secco|seco|trocken)\b/i, label: "Dry", range: "17 to 32 g/L" },
  { re: /\b(doux|dolce|dulce|mild)\b/i, label: "Doux", range: "over 50 g/L" },
];

function buildSugarProfile({ wine, list, listSource, zeroDosageLabel, sheetDosage, noAddedCheck, shopList, shopSource }) {
  const styleText = `${wine.name} ${wine.style}`;
  const sparkling = /sparkl|spumante|champagne|cava|cr[eé]mant|prosecco|franciacorta|sekt|brut|frizzante|mousseux|espumoso/i.test(styleText);
  const items = (list || []).map((x) => ({ raw: x, name: String(x).replace(/^[^:]*:\s*/, "").trim() }));
  const src = listSource || { origin: "", url: "", label: "Ingredient list" };
  const nv = (detail = "Not verified: not disclosed in the sources found.") => ({ status: "not_verified", detail, origin: "", url: "" });
  const profile = { sparkling, fermentation: nv(), dosage: sparkling ? nv() : { status: "not_applicable", detail: "Still wine: no dosage.", origin: "", url: "" }, sweetening: nv(), concentrate: null };

  const dosageItems = items.filter((x) => SUGAR_TERMS.dosage.test(x.raw));
  const tirageItems = items.filter((x) => SUGAR_TERMS.tirage.test(x.raw));
  const plainSugar = items.filter((x) => SUGAR_TERMS.plainSugar.test(x.name));
  const concentrate = items.filter((x) => SUGAR_TERMS.concentrate.test(x.raw));
  const sweeteners = items.filter((x) => SUGAR_TERMS.sweetener.test(x.raw));
  const from = { origin: src.origin, url: src.url };

  // Fermentation (tirage): neutral either way.
  if (tirageItems.length) profile.fermentation = { status: "used", detail: `${src.label} lists ${tirageItems.map((x) => x.raw).join(", ")}: sugar used during fermentation.`, ...from };
  else if (sparkling && zeroDosageLabel && plainSugar.length) profile.fermentation = { status: "used", detail: `${src.label} lists ${plainSugar.map((x) => x.raw).join(", ")}; with zero dosage this is sugar used during the second fermentation (tirage), consumed by the yeast.`, ...from };

  // Dosage.
  if (sparkling) {
    if (sheetDosage && sheetDosage.value > 0) profile.dosage = { status: "added", amount_g_l: sheetDosage.value, detail: `Tech sheet: dosage ${sheetDosage.text} g/L.`, origin: "Winery tech sheet", url: sheetDosage.url || "" };
    else if (dosageItems.length && !zeroDosageLabel) profile.dosage = { status: "added", detail: `${src.label} lists ${dosageItems.map((x) => x.raw).join(", ")}.`, ...from };
    else if (zeroDosageLabel || (sheetDosage && sheetDosage.value === 0)) profile.dosage = { status: "none", detail: `${zeroDosageLabel ? `Label says "${zeroDosageLabel}"` : "Tech sheet: dosage 0 g/L"}: no sweetening dosage added. This does not mean zero residual sugar.`, origin: zeroDosageLabel ? "Bottle label" : "Winery tech sheet", url: "" };
    else if (plainSugar.length) profile.dosage = nv(`${src.label} lists ${plainSugar.map((x) => x.raw).join(", ")} but doesn't say whether it was used for fermentation (tirage) or dosage.`);
    else {
      const term = SPARKLING_TERMS.find((t) => t.re.test(styleText));
      if (term && term.label !== "Brut Nature") {
        profile.dosage = { status: "not_verified", detail: `Label says "${term.label}", the EU category for ${term.range} of sugar in the finished wine. That sweetness can come from a dosage or from stopping fermentation early, so added dosage is not verified.`, origin: "Bottle label", url: "" };
      }
    }
  }
  // A shop's copy of the ingredient list: shown for information, never verified.
  if (profile.fermentation.status === "not_verified" && sparkling && (shopList || []).some((x) => SUGAR_TERMS.plainSugar.test(String(x).replace(/^[^:]*:\s*/, "").trim()) || SUGAR_TERMS.tirage.test(x))) {
    profile.fermentation = { status: "reported", detail: `A shop's copy of the ingredient list (${shopSource?.host || "retailer"}) lists sugar; in sparkling wine this is usually sugar for the second fermentation. Not verified by the producer.`, origin: shopSource?.host ? `Other source: ${shopSource.host}` : "", url: shopSource?.url || "" };
  }

  // Sweetening (other than dosage).
  if (sweeteners.length) profile.sweetening = { status: "added", detail: `${src.label} lists ${sweeteners.map((x) => x.raw).join(", ")}.`, ...from };
  else if (!sparkling && plainSugar.length) profile.sweetening = { status: "added", detail: `${src.label} lists ${plainSugar.map((x) => x.raw).join(", ")} in a still wine.`, ...from };
  else if (noAddedCheck?.status === "pass" && ["lab", "certified", "winery", "third_party"].includes(noAddedCheck.evidence)) profile.sweetening = { status: "none_stated", detail: noAddedCheck.detail, origin: noAddedCheck.origin || "", url: noAddedCheck.source_url || "" };

  // Concentrated must: disclosed, purpose not stated.
  if (concentrate.length) profile.concentrate = { detail: `${src.label} lists ${concentrate.map((x) => x.raw).join(", ")}. Used either to raise alcohol before fermentation or to sweeten; the source doesn't say which.`, ...from };

  // The "No added sugar" standard, from the above.
  let check = null;
  if (profile.dosage.status === "added") check = { status: "fail", detail: `Dosage sugar added: ${profile.dosage.detail}`, url: profile.dosage.url };
  else if (profile.sweetening.status === "added") check = { status: "fail", detail: `Sweetening added: ${profile.sweetening.detail}`, url: profile.sweetening.url };
  else if (profile.sweetening.status === "none_stated") check = null; // keep the producer's statement as is
  else {
    const notes = [profile.fermentation.status === "used" ? "sugar was used during fermentation (neutral)" : "", profile.dosage.status === "none" ? "no dosage" : "", profile.concentrate ? "concentrated must listed, purpose not stated" : ""].filter(Boolean);
    check = { status: "unknown", detail: `Not verified: no producer statement that no sugar was added${notes.length ? `; ${notes.join(", ")}` : ""}.`, url: "" };
  }
  return { profile, check };
}

// ---------- one Claude call with tools, under a deadline ----------
// At the deadline the call is cut and, if earlier turns gathered anything, a
// quick no-tools follow up turns what was found into the JSON answer.

async function runAgent({ name, system, content, schema, tools = [], effort = "low", send, deadline, model = MODEL, diag = [] }) {
  const started = Date.now();
  const mine = createUsage(); // what this one agent used, for the scan log
  const note = (outcome, error) => { const u = summarizeUsage(mine); diag.push({ name, model, ms: Date.now() - started, outcome, cost: { dollars: u.dollars, calls: u.calls, searches: u.searches, inTok: u.inputTokens, outTok: u.outputTokens }, ...(error ? { error: String(error).slice(0, 300) } : {}) }); };
  const client = await getClient();
  const messages = [{ role: "user", content }];
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(1000, deadline - Date.now()));
  let linkCalls = 0;

  const call = (extra = {}, signal) => {
    const stream = client.beta.messages.stream(
      {
        model,
        max_tokens: 16000,
        system,
        messages,
        ...(tools.length ? { tools } : {}),
        output_config: { effort, format: { type: "json_schema", schema } },
        // Speed: no thinking. Sonnet 5.5 turns it off with between_tools; Haiku 5.5 with disabled.
        thinking: model.includes("haiku") ? { type: "disabled" } : { type: "between_tools" },
        // Server side refusal fallbacks are not offered for Haiku.
        ...(model.includes("haiku") ? {} : { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" }),
        ...extra,
      },
      signal ? { signal } : undefined
    );
    stream.on("contentBlock", (block) => {
      if (block.type === "server_tool_use" && block.input) {
        if (block.input.query) send({ type: "search", text: block.input.query });
        if (block.input.url) send({ type: "fetch", text: block.input.url });
      }
    });
    return stream.finalMessage().then((msg) => {
      addUsage(usageScope.getStore(), msg);
      addUsage(mine, msg);
      return msg;
    });
  };
  const parse = (msg) => {
    if (!msg) { note("no message"); return null; }
    if (msg.stop_reason === "refusal") { note("refusal"); return null; }
    const text = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    const start = text.indexOf("{");
    try {
      const out = start < 0 ? null : JSON.parse(text.slice(start));
      note(out ? "ok" : `no json (stop ${msg.stop_reason})`);
      return out;
    } catch (e) { note(`bad json (stop ${msg.stop_reason})`, e.message); return null; }
  };

  try {
    for (let turn = 0; turn < 8; turn++) {
      const msg = await call({}, ctrl.signal);
      if (msg.stop_reason === "pause_turn") {
        messages.push({ role: "assistant", content: msg.content });
        continue;
      }
      if (msg.stop_reason === "tool_use") {
        messages.push({ role: "assistant", content: msg.content });
        const calls = msg.content.filter((b) => b.type === "tool_use");
        const results = await Promise.all(
          calls.map(async (c) => {
            if (c.name !== FIND_LINKS_TOOL.name || typeof c.input?.url !== "string" || ++linkCalls > 2) {
              return { type: "tool_result", tool_use_id: c.id, is_error: true, content: "Not available. Use what you have." };
            }
            const out = await findPageLinks(c.input.url);
            return { type: "tool_result", tool_use_id: c.id, is_error: Boolean(out.error), content: JSON.stringify(out) };
          })
        );
        messages.push({ role: "user", content: results });
        continue;
      }
      return parse(msg);
    }
    return null;
  } catch (err) {
    if (!ctrl.signal.aborted) {
      console.error(`[${name}]`, err);
      note("error", err?.message || err);
      // Retry once on the backup model if there is time left.
      if (model !== BACKUP_MODEL && deadline - Date.now() > 5000) {
        clearTimeout(timer);
        return runAgent({ name: `${name}@backup`, system, content, schema, tools, effort, send, deadline, model: BACKUP_MODEL, diag });
      }
      return null;
    }
    console.error(`[${name}] deadline reached`);
    if (messages.length < 3) { note("deadline, nothing gathered"); return null; }
    try {
      messages.push({ role: "user", content: [{ type: "text", text: "Time is up. Using only what you found so far, return the JSON answer now. Mark anything not yet confirmed as unknown." }] });
      return parse(await call({ tool_choice: { type: "none" } }, AbortSignal.timeout(6000)));
    } catch (e) {
      console.error(`[${name}] wrap up failed`, e.message);
      note("deadline, wrap up failed", e.message);
      return null;
    }
  } finally {
    clearTimeout(timer);
  }
}


// ---------- research packet ----------
// Instead of paying the model to run and re-read a dozen separate web
// searches, the code runs the searches (Google results through Bright Data),
// fetches the best pages, keeps only the sentences that matter, and ONE model
// call reads that evidence. Falls back to the older search agents when it
// cannot run.

const SKIP_RESULT_HOSTS = /(^|\.)(facebook|instagram|pinterest|twitter|x|tiktok|reddit|youtube|linkedin|quora|yelp)\.com$|^youtu\.be$/i;
const KEYWORD_RE = /vegan|animal|organic|biolog|non[\s-]?gmo|\bgmo\b|\bogm\b|sulphite|sulfite|\bso2\b|ingredient|contains|sugar|calorie|kcal|carb|abv|alcohol|% ?vol|harvest|hand[\s-]?pick|sustainab|certif|ccof|usda|demeter|gluten|fining|fined|residual|regenerat|b corp|climate|dry[\s-]farm|flavou?r|additive|no added/i;

let serpFails = [];
let serpRescued = [];
async function serpSearch(query) {
  if (!HAS_UNLOCKER) return [];
  // A dedicated search zone (BRIGHTDATA_SERP_ZONE) is used when the account has one; it is built for this.
  const zoneExtra = process.env.BRIGHTDATA_SERP_ZONE ? { zone: process.env.BRIGHTDATA_SERP_ZONE } : {};
  const parse = (buf, tag) => {
    try {
      const d = JSON.parse(buf.toString("utf8"));
      if (Array.isArray(d.organic) && d.organic.length) {
        return d.organic.filter((r) => r && typeof r.link === "string").map((r, i) => ({
          rank: i, title: String(r.title || ""), url: r.link, display: String(r.display_link || r.link || ""), snippet: String(r.description || ""), source: String(r.source || ""),
        }));
      }
      // A real answer with no results (a narrow filetype or site search) is final.
      if (d.general && Number(d.general.results_cnt) === 0) return [];
      serpFails.push(`${tag} ${buf.length}b keys ${Object.keys(d).slice(0, 6).join(",")}`);
    } catch { serpFails.push(`${tag} ${buf.length}b: ${buf.toString("utf8").slice(0, 70).replace(/\s+/g, " ")}`); }
    return null;
  };
  // Google first. The service locks a search for a minute after it fails once, so the
  // second try words the search a little differently; then Bing answers the same search.
  const tries = [
    ["g0", `https://www.google.com/search?q=${encodeURIComponent(query)}&hl=en&gl=us&brd_json=1`],
    ["g1", `https://www.google.com/search?q=${encodeURIComponent(`${query} wine`)}&hl=en&gl=us&pws=0&brd_json=1`],
    ["bing", `https://www.bing.com/search?q=${encodeURIComponent(query)}&setLang=en-US&cc=US&brd_json=1`],
  ];
  for (let a = 0; a < tries.length; a++) {
    if (a) await new Promise((r) => setTimeout(r, 300));
    const buf = await unlockedFetch(tries[a][1], 15000, zoneExtra);
    if (!buf) { serpFails.push(`${tries[a][0]} no reply (${unlockerLastError})`); continue; }
    const out = parse(buf, tries[a][0]);
    if (out) { if (a) serpRescued.push(tries[a][0]); return out; }
  }
  return [];
}

// Google result links often go through a redirect page that names the real address.
async function resolveResultUrl(url) {
  if (!/^https:\/\/www\.google\.com\/(goto|url)\b/.test(url)) return url;
  try {
    const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(6000), headers: { "User-Agent": "Mozilla/5.0 (compatible; WineBabeScanner/1.0)" } });
    const loc = res.headers.get("location");
    if (loc && /^https?:/.test(loc)) return loc;
    const m = (await res.text()).match(/HREF="([^"]+)"/i);
    if (m) return m[1].replace(/&amp;/g, "&");
  } catch {}
  return "";
}

const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, "").toLowerCase(); } catch { return ""; } };

// How much to trust a source for this wine: its own winery or brand first.
function classifyResult(r, wine, siteHost) {
  const hostText = hostOf(r.url.startsWith("http") && !/google\.com/.test(r.url) ? r.url : (r.display.split(" ")[0] || ""));
  const prod = norm(wine.producer).split(" ").filter((w) => w.length > 3);
  const disp = (r.display || "").toLowerCase();
  // The brand's own site: the known site, or a host (not a page path) carrying a distinctive word of the producer's name.
  const dispHost = disp.replace(/^https?:\/\//, "").split(/[\s›/]/)[0];
  const prodKey = prod.filter((w) => !PRODUCER_NOISE.has(w) && !["live", "your", "best", "life", "wine", "wines", "the"].includes(w));
  const ownHost = (siteHost && (hostText.endsWith(siteHost) || dispHost.endsWith(siteHost))) || prodKey.some((w) => dispHost.includes(w) || hostText.includes(w));
  if (/barnivore\.com/.test(disp) || /barnivore\.com/.test(hostText)) return { kind: "barnivore", score: 0 };
  if (ownHost) return { kind: "winery", score: 100 };
  if (HARD_SHOPS.test(hostText) || new RegExp(GROCER_HOSTS, "i").test(disp.replace(/^https?:\/\//, "").split(/[\s›/]/)[0])) return { kind: "retailer", score: 70 };
  if (/ccof|usda\.gov|demeter|equalitas|sqnpi|vegan\.org|bcorporation/.test(disp)) return { kind: "certifier", score: 60 };
  if (/vivino|wine-searcher|cellartracker/.test(disp)) return { kind: "retailer", score: 15 };
  return { kind: "retailer", score: 40 };
}

// Does a page's text belong to this exact wine (not another wine of the brand)?
function textFitsWine(text, wine) {
  const nameWords = norm(wine.name).split(" ").filter((w) => w.length > 2);
  if (!nameWords.length) return true;
  const words = new Set(norm(text.slice(0, 6000)).split(" "));
  const hits = nameWords.filter((w) => words.has(w)).length;
  const need = STYLE_WORDS.filter((w) => REQUIRED_STYLE.has(w) && nameWords.includes(w));
  return hits >= Math.ceil(nameWords.length * 0.6) && need.every((w) => words.has(w));
}

// The few lines of a page that carry facts about the wine.
function excerptOf(text, max = 1700) {
  const lines = String(text || "").split(/\n+/).map((l) => l.trim()).filter((l) => l.length > 3);
  const keep = [];
  let used = 0;
  const head = lines.slice(0, 2).join(" ").slice(0, 200);
  if (head) { keep.push(head); used += head.length; }
  for (const l of lines) {
    if (!KEYWORD_RE.test(l)) continue;
    const t = l.slice(0, 320);
    if (keep.includes(t)) continue;
    if (used + t.length > max) break;
    keep.push(t); used += t.length;
  }
  return keep.join("\n");
}

// The brand's own general pages, found from its sitemap (no search needed):
// FAQ, ingredients, transparency, about. They state what holds for all its wines.
const BRAND_PAGE_RE = /\/(?:pages\/)?[a-z0-9-]*(faq|ingredient|transparen|nutrition|standard|promise|sustainab|about|our-(?:wine|story|process|philosophy)|clean|quality)[a-z0-9-]*\/?$/i;
const BRAND_PAGE_SKIP = /career|job|privacy|terms|shipping|contact|sign-?up|newsletter|sms|gift|sale|waitlist|giveaway|affiliate|referral|compliance|covid/i;
async function brandSitePages(siteHost) {
  if (!siteHost) return [];
  const get = async (u) => { try { const r = await fetch(u, { signal: AbortSignal.timeout(6000), redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (compatible; WineBabeScanner/1.0)" } }); return r.ok ? (await r.text()).slice(0, 1_500_000) : ""; } catch { return ""; } };
  const locs = (xml) => [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1].replace(/&amp;/g, "&"));
  const root = `https://${siteHost}`;
  let urls = [];
  const top = locs(await get(`${root}/sitemap.xml`));
  const subs = top.filter((u) => /\.xml(\?|$)/i.test(u));
  if (subs.length) {
    const pick = subs.filter((u) => /page/i.test(u)).slice(0, 2);
    urls = (await Promise.all((pick.length ? pick : subs.slice(0, 2)).map(async (u) => locs(await get(u))))).flat();
  } else urls = top;
  const order = ["faq", "ingredient", "transparen", "nutrition", "standard", "sustainab", "about"];
  const rank = (u) => { const i = order.findIndex((w) => u.toLowerCase().includes(w)); return i < 0 ? 9 : i; };
  let found = urls.filter((u) => hostOf(u).endsWith(siteHost) && BRAND_PAGE_RE.test(new URL(u).pathname) && !BRAND_PAGE_SKIP.test(u)).sort((a, b) => rank(a) - rank(b)).slice(0, 4);
  if (!found.length) found = [`${root}/pages/faq`, `${root}/faq`, `${root}/about`];
  return [...new Set([...found, `${root}/`])];
}

async function gatherEvidence(wine, site, diag) {
  const name = brandAndName(wine);
  const siteHost = hostOf(site || "");
  const queries = [
    ["nutrition", `${name} nutrition facts`],
    ["specs", `${name} tech specs`],
    ["ingredients", `${name} ingredients`],
    ["claims", `${name} vegan organic non GMO sustainable gluten free`],
    ["claims2", `${name} "no added sugar" OR "no sugar added" OR "non GMO" OR "no additives" OR "no flavor additives"`],
    // Farming and certifications are about the producer, not one wine.
    ["farm", `${wine.producer || name} winery certified sustainable OR organic vineyards certification`],
    ["barnivore", `barnivore ${wine.producer || name}`],
    ["label", `${name} back label`],
    ["stores", `${name} walmart total wine`],
    ...(siteHost ? [["site", `site:${siteHost} ${wine.name}`]] : []),
    ["pdf", `${name} technical sheet filetype:pdf`],
    // The brand's own general pages (FAQ, about, standards): statements that cover all its wines.
  ];
  const t0 = Date.now();
  // At most 4 searches at a time: the search service answers empty when it gets too many at once.
  const results = new Array(queries.length);
  let nextQ = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (nextQ < queries.length) { const i = nextQ++; const [k, q] = queries[i]; results[i] = { k, q, res: await serpSearch(q) }; }
  }));
  diag.push({ name: "serp", ms: Date.now() - t0, outcome: results.map((r) => `${r.k}:${r.res.length}`).join(" ") });
  if (serpFails.length || serpRescued.length) { diag.push({ name: "serp-fails", outcome: `rescued by ${serpRescued.join(",") || "none"} || ${serpFails.slice(0, 10).join(" | ")}`.slice(0, 900) }); serpFails = []; serpRescued = []; }

  const nameWords = norm(wine.name).split(" ").filter((w) => w.length > 2 && !VARIETIES.some((v) => v.split(" ").includes(w)));
  const seen = new Set();
  const all = [];
  const prodKeys = producerTokens(wine);
  for (const { k, res } of results) for (const r of res) {
    const key = `${r.display}|${r.title}`;
    if (seen.has(key)) continue; seen.add(key);
    const hay = `${r.title} ${r.snippet} ${r.display}`.toLowerCase();
    const c0 = classifyResult(r, wine, siteHost);
    const brandWide = k === "brand" && c0.kind === "winery";
    // A farming or certification result is about the producer: its name must be there.
    const prodWide = k === "farm" && prodKeys.length > 0 && prodKeys.some((w) => hay.includes(w));
    if (!brandWide && !prodWide && nameWords.length && !nameWords.some((w) => hay.includes(w))) continue; // not about this wine
    if (SKIP_RESULT_HOSTS.test(hostOf(r.display.split(" ")[0]))) continue;
    const c = c0;
    all.push({ ...r, q: k, brandWide, prodWide: prodWide && !nameWords.some((w) => hay.includes(w)), kind: brandWide ? "brand-wide" : c.kind, score: c.score + (10 - Math.min(10, r.rank)) + (k === "nutrition" || k === "ingredients" ? 3 : 0) });
  }
  // Barnivore entry for the producer.
  const bvCand = results.find((r) => r.k === "barnivore")?.res.filter((r) => /barnivore\.com/.test(`${r.display} ${r.url}`)) || [];
  let barnivoreUrl = "";
  // Only an entry for this producer: its name must be in the result title or address (not an importer or a look alike brand).
  const bvWords = norm(`${wine.producer}`).split(" ").filter((t) => t.length >= 4 && !PRODUCER_NOISE.has(t));
  for (const r of bvCand.slice(0, 4)) {
    const u = await resolveResultUrl(r.url);
    const hay = norm(`${r.title} ${decodeURIComponent(u)}`);
    // Most of the producer's name must be there, and the entry must not be a brewery, cidery or distillery.
    const bvHits = bvWords.filter((w) => hay.includes(w)).length;
    if (/barnivore\.com\/(wine|products)\//i.test(u) && !/beers?\b|brewing|brewery|cider|spirits|distill/i.test(hay) && bvWords.length && bvHits >= Math.ceil(bvWords.length * 0.6)) { barnivoreUrl = u; break; }
  }
  // Tech sheet PDFs found by the specs search.
  const pdfCands = ["sitepdf", "pdf", "specs"].flatMap((k) => results.find((r) => r.k === k)?.res || []).filter((r) => /\.pdf|pdf/i.test(`${r.display} ${r.url}`)).slice(0, 8);
  const pdfUrls = (await Promise.all(pdfCands.map((r) => resolveResultUrl(r.url)))).filter((u) => /^https?:\/\//.test(u));
  // Best pages to read.
  const ranked0 = all.filter((r) => r.kind !== "barnivore").sort((a, b) => b.score - a.score);
  // The brand's own general pages come straight from its site (sitemap), plus any the search found.
  // The brand's own host as the search shows it (the site named at the start is sometimes a sister domain).
  const dispHostOf = (r) => (r.display || "").replace(/^https?:\/\//, "").split(/[\s›/]/)[0].replace(/^www\./, "").toLowerCase();
  const ownCount = {};
  for (const r of all) if (r.kind === "winery" || r.kind === "brand-wide") { const h = dispHostOf(r); if (h && prodKeys.some((w) => h.includes(w))) ownCount[h] = (ownCount[h] || 0) + 1; }
  const seenOwn = Object.entries(ownCount).sort((a, b) => b[1] - a[1]).map(([h]) => h);
  const brandHosts = [...new Set([siteHost, ...seenOwn].filter(Boolean))].slice(0, 2);
  const sitePages = [...new Set((await Promise.all(brandHosts.map((h) => brandSitePages(h).catch(() => [])))).flat())].slice(0, 7);
  diag.push({ name: "brand-pages", outcome: `${brandHosts.join(" + ") || "no site"}: ${sitePages.join(" , ")}`.slice(0, 400) });
  const sp = sitePages.map((url) => ({ title: "Brand page", display: hostOf(url), snippet: "", url, kind: "brand-wide", brandWide: true, rank: 0, score: 0 }));
  // A spread of sources, like a person would open: a few of the brand's own pages for this wine, then
  // one page per shop, importer or database (that is where "no added sugar", "non GMO" and ingredient
  // lists are often printed), then the producer's farming and certification pages.
  const winePages = [];
  const perHost = {};
  for (const r of ranked0.filter((x) => !x.brandWide && !x.prodWide)) {
    const h = dispHostOf(r);
    const capH = r.kind === "winery" ? 3 : 1;
    if ((perHost[h] || 0) >= capH) continue;
    perHost[h] = (perHost[h] || 0) + 1;
    winePages.push(r);
    if (winePages.length >= 12) break;
  }
  const farmPages = ranked0.filter((x) => x.prodWide).sort((a, b) => Number(b.kind === "certifier") - Number(a.kind === "certifier") || b.score - a.score).filter((r, i, a) => a.findIndex((q) => dispHostOf(q) === dispHostOf(r)) === i).slice(0, 3);
  const picks = [...winePages, ...farmPages, ...sp, ...ranked0.filter((r) => r.brandWide && !sitePages.includes(r.url)).slice(0, 2)];
  const resolved = await Promise.all(picks.map(async (r) => ({ ...r, real: await resolveResultUrl(r.url) })));
  const pagesToRead = resolved.filter((r) => /^https?:\/\//.test(r.real) && !/\.pdf(\?|$)/i.test(r.real) && !/(^|\.)kroger\.com$/.test(hostOf(r.real)));
  const t1 = Date.now();
  const slow = (ms) => new Promise((res) => setTimeout(() => res(""), ms));
  const read = await Promise.all(pagesToRead.map(async (r) => ({ ...r, text: await Promise.race([pageText(r.real, 6000, r.brandWide ? 40000 : 12000).catch(() => ""), slow(16000)]) })));
  // A producer wide page (farming, certification) must name the producer; a wine page must be this wine.
  const namesProducer = (t) => { const w = new Set(norm(t.slice(0, 20000)).split(" ")); return prodKeys.length > 0 && prodKeys.every((k) => w.has(k)); };
  const usable = read.filter((r) => r.text && (r.brandWide || (r.prodWide ? namesProducer(r.text) : textFitsWine(r.text, wine))));
  diag.push({ name: "pages", ms: Date.now() - t1, outcome: `${usable.length}/${read.length} read and about this wine: ${usable.map((r) => hostOf(r.real)).join(", ")}`.slice(0, 300) });
  return {
    serp: await Promise.all([...all].sort((a, b) => b.score - a.score).slice(0, 40).map(async (r) => ({ title: r.title, display: r.display, snippet: r.snippet, kind: r.prodWide ? `${r.kind}, about the producer` : r.kind, url: (resolved.find((x) => x.url === r.url)?.real) || await resolveResultUrl(r.url).catch(() => "") }))),
    // Brand wide pages go first and get more room: they carry the statements for every wine.
    pages: [...usable.filter((r) => r.brandWide), ...usable.filter((r) => !r.brandWide)].map((r) => ({ url: r.real, kind: r.prodWide ? `${r.kind}, about the producer` : r.kind, host: hostOf(r.real), excerpt: excerptOf(r.text, r.brandWide ? 3200 : 1700), big: Boolean(r.brandWide), text: r.text })),
    barnivoreUrl, pdfUrls,
    // Pages confirmed to be about this wine first (their label photos carry calories and claims), brand wide pages last.
    labelPages: [...usable.filter((r) => !r.brandWide && !r.prodWide).map((r) => r.real), ...resolved.filter((r) => !r.brandWide && !r.prodWide).map((r) => r.real)].filter((u, i, a) => /^https?:\/\//.test(u) && a.indexOf(u) === i).slice(0, 7),
  };
}

const EVIDENCE_SCHEMA = {
  type: "object", additionalProperties: false, required: ["nutrition", "ingredients", "claims", "brand"],
  properties: {
    brand: {
      type: "object", additionalProperties: false, required: ["sugar_g_per_5oz", "sugar_applies", "sugar_quote", "sugar_url", "sulfites_quote", "sulfites_url"],
      properties: { sugar_g_per_5oz: { type: ["number", "null"] }, sugar_applies: { type: "boolean" }, sugar_quote: { type: "string" }, sugar_url: { type: "string" }, sulfites_quote: { type: "string" }, sulfites_url: { type: "string" } },
    },
    nutrition: {
      type: "object", additionalProperties: false,
      required: ["calories_5oz", "carbs_5oz", "sugar_g_5oz", "residual_sugar_g_l", "abv", "source_url", "source_kind"],
      properties: {
        calories_5oz: { type: ["number", "null"] }, carbs_5oz: { type: ["number", "null"] }, sugar_g_5oz: { type: ["number", "null"] },
        residual_sugar_g_l: { type: ["number", "null"] }, abv: { type: ["number", "null"] },
        source_url: { type: "string" }, source_kind: { type: "string", enum: ["winery", "importer", "retailer", "other", "none"] },
      },
    },
    ingredients: {
      type: "object", additionalProperties: false, required: ["found", "ingredients", "source", "source_url"],
      properties: { found: { type: "boolean" }, ingredients: { type: "array", items: { type: "string" } }, source: { type: "string", enum: ["winery", "importer", "elabel", "retailer", "none"] }, source_url: { type: "string" } },
    },
    claims: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["claim", "polarity", "source_kind", "url", "quote", "this_wine"],
        properties: {
          claim: { type: "string", enum: LABEL_CLAIMS },
          polarity: { type: "string", enum: ["yes", "no"] },
          source_kind: { type: "string", enum: ["brand", "winery", "importer", "distributor", "retailer", "certifier"] },
          url: { type: "string" }, quote: { type: "string" }, this_wine: { type: "boolean" },
        },
      },
    },
  },
};
const EVIDENCE_SYSTEM = `You read evidence about ONE wine for the Wine Babe app and fill in what it states. The evidence is search results (titles and snippets) and excerpts from web pages, each with its address. Use only this evidence; never add anything from memory.
nutrition: per 5 oz (147.87 ml) figures. If a page gives per 100 ml, multiply by 1.4787; a label per serving of 5 oz is already per 5 oz. Take numbers only from a page about this exact wine (winery, importer or retailer product page). Null for anything not stated. source_url is the page, source_kind its type.
ingredients: only an explicit ingredient list for this exact wine, in the order listed (found true). "Wine" or "Grapes" alone from a shop is not a list: found false unless two or more items. Contains sulfites alone is not a list.
claims: one entry per claim a page makes about this wine, with the page address in url and the exact short wording in quote. Claims: ${LABEL_CLAIMS.join(", ")}. no_added_sulfites only for an explicit "no added sulfites / senza solfiti aggiunti" statement. polarity "yes" when the page says it is so, "no" when it says it is not (for example "not vegan", "not certified organic"). this_wine true only when the page is about this exact wine; false for a brand wide statement. source_kind: brand or winery for the producer's own pages, importer or distributor, retailer for shops, certifier for a certifying body. Never infer: "low sugar" is not "no added sugar", "natural" is not "organic", "sustainable" needs a stated practice or certification.
Pages and results marked "about the producer" (certifier lists, the winery's sustainability page, news of a certification) support the producer wide claims sustainable and organic with this_wine false: a named certification (Certified California Sustainable, SIP, LODI Rules, Equalitas, SQNPI, HVE, Demeter, CCOF...) or a stated practice is sustainable "yes"; "we are not certified organic" is organic "no". Read shop and importer pages for this wine carefully too: "no sugar added", "non GMO", "no flavor additives" printed there are claims with that page as source.
brand: statements the producer's OWN pages make about ALL its wines (pages marked [brand-wide] or [winery]). sugar_g_per_5oz: only an explicit number the brand states for its wines per serving or glass ("all our still wines have 0 g sugar per serving", "less than 1 g sugar per glass" = 1), else null; "low sugar", "no added sugar" or "dry" is not a number. sugar_applies true only when the statement covers this wine (a statement about still wines does not cover a sparkling wine). sugar_quote the exact wording, sugar_url the page. sulfites_quote: the brand's stated sulfite level for its wines ("less than 100 ppm sulfites") or "" ; sulfites_url the page. Brand wide claims (vegan, organic grapes, no added sugar, non GMO...) also go in claims with this_wine false.
A search result's snippet counts as that page's words: a claim printed in a snippet ("No Added Sugars", "Non GMO", "sustainably farmed") is a claim with that result's address as url, when the result is about this wine or its producer.
If the evidence does not say, leave it out.`;

async function readEvidence(wine, packet, diag, send, deadline) {
  let text = `Wine: ${wineLine(wine)}\n\nSEARCH RESULTS\n`;
  packet.serp.forEach((r, i) => { text += `- ${r.title} (${/^https?:\/\//.test(r.url || "") ? r.url.slice(0, 160) : r.display}) [${r.kind}]: ${r.snippet.slice(0, 260)}\n`; });
  text += "\nPAGES (excerpts)\n";
  let budget = 30000;
  for (const p of packet.pages) {
    const ex = p.excerpt.slice(0, Math.min(p.big ? 3200 : 1700, budget));
    if (!ex) continue;
    text += `\n[${p.kind}] ${p.url}\n${ex}\n`;
    budget -= ex.length;
    if (budget <= 0) break;
  }
  const out = await runAgent({ diag, name: "evidence", model: SMART_MODEL, system: EVIDENCE_SYSTEM, schema: EVIDENCE_SCHEMA, send, deadline, content: [{ type: "text", text }], tools: [] });
  return out;
}

// ---------- merge ----------

const STATUS_RANK = { pass: 3, fail: 3, na: 2, unknown: 0 };
function better(a, b) {
  if (!a) return b;
  if (!b) return a;
  const ra = STATUS_RANK[a.status] ?? 0, rb = STATUS_RANK[b.status] ?? 0;
  if (ra !== rb) return ra > rb ? a : b;
  const wa = EVIDENCE[a.evidence]?.weight ?? 0, wb = EVIDENCE[b.evidence]?.weight ?? 0;
  if (wa !== wb) return wa > wb ? a : b;
  if ((a.scope === "this_wine") !== (b.scope === "this_wine")) return a.scope === "this_wine" ? a : b;
  return a;
}

function summarize(wine, checks, nutrition) {
  const top = ALL_ITEMS.filter((i) => i.top);
  const byId = Object.fromEntries(checks.map((c) => [c.id, c]));
  const ok = top.filter((i) => byId[i.id]?.status === "pass").length;
  const rs = nutrition.residual_sugar_g_l;
  const sugar =
    rs == null ? "We could not find a published sugar number."
    : Math.round(rs * 14.787) / 100 <= 1 ? `It has about ${(rs * 0.14787).toFixed(1)} g of sugar per 5 oz glass, at or under the 1 g mark.`
    : `It has about ${(rs * 0.14787).toFixed(1)} g of sugar per 5 oz glass, over the 1 g mark.`;
  return `${[wine.producer, wine.name].filter(Boolean).join(" ")}${wine.vintage ? ` ${wine.vintage}` : ""}: ${ok} of the items we look for are backed by a source. ${sugar}`;
}

const EMPTY_NUTRITION = { abv: null, residual_sugar_g_l: null, calories_5oz: null, carbs_5oz: null, total_so2_mg_l: null, free_so2_mg_l: null, ph: null, ta_g_l: null, source: "none" };

// Bump when scan logic changes, so results from older versions are not reused.
const ENGINE_VERSION = "v77";
// The identify step can name the same wine slightly differently between runs
// ("Prosecco Treviso Brut Nature" vs "Prosecco Treviso DOC Brut Nature"), so
// the key drops appellation words, sorts the rest, and treats NV as no vintage.
const KEY_NOISE = new Set(["doc", "docg", "igt", "igp", "aoc", "aop", "do", "doca", "dop", "ava", "spumante", "vino", "wine", "wines", "the", "and", "di", "de", "del", "della"]);
const keyWords = (x) => [...new Set(norm(x).split(" ").filter((t) => t && !KEY_NOISE.has(t)))].sort().join("-");
const cacheKeyOld = (w) => {
  const vintage = /^(19|20)\d{2}$/.test(String(w.vintage || "").trim()) ? String(w.vintage).trim() : "nv";
  return `${ENGINE_VERSION}__${keyWords(w.producer)}__${keyWords(w.name)}__${vintage}`;
};
// The wine name part leaves out the brand's own words, so "LYBL Cabernet
// Sauvignon" and "Cabernet Sauvignon" by LYBL are one wine.
const cacheKey = (w) => {
  const vintage = /^(19|20)\d{2}$/.test(String(w.vintage || "").trim()) ? String(w.vintage).trim() : "nv";
  const prod = new Set(keyWords(w.producer).split("-"));
  const nameAll = keyWords(w.name).split("-").filter(Boolean);
  const nameOnly = nameAll.filter((t) => !prod.has(t));
  return `${ENGINE_VERSION}__${keyWords(w.producer)}__${(nameOnly.length ? nameOnly : nameAll).join("-")}__${vintage}`;
};

// ---------- shared brain ----------
// One permanent entry per wine (producer + name + vintage), shared by every
// user and kept across engine versions. A scan of a wine already in the brain
// returns it at once; a rescan runs the full research again and merges: new
// verified facts are added, and verified facts the new run missed are kept.
// Statements a winery publishes on its own public pages that automated
// readers cannot always open (for example behind an age check). Each entry was
// read from the winery's page by a person and keeps its source link.
const WINERY_STATEMENTS = [
  { producer: /contesse/i, id: "hand_harvested", scope: "producer", quote: "Vinification: manual grape harvesting",
    url: "https://lecontesse.it/en/prodotto/prosecco-doc-brut-nature-en/",
    also: ["https://lecontesse.it/en/prodotto/conegliano-valdobbiadene-docg-en/", "https://lecontesse.it/en/prodotto/pinot-grigio-doc-venezia-en/"] },
];

// Bump when the research improves: wines saved by an older revision are
// researched again the next time they are scanned (and merged into the entry).
const BRAIN_REV = 7;
const brainKey = (w) => cacheKey(w).replace(/^[^_]+__/, "brain__");
// Saved results whose sugar verdict rests on a shop page alone lose that
// verdict (the figure was never confirmed by the winery or importer).
function scrubShopNegatives(result) {
  if (!result?.checks) return result;
  // A Barnivore entry saved for another company (an importer, a look alike brand) is dropped too.
  const pw = norm(`${result.wine?.producer || ""}`).split(" ").filter((t) => t.length >= 4 && !PRODUCER_NOISE.has(t));
  const wrongBarnivore = (c) => /barnivore\.com/i.test(c.source_url || "") && pw.length && !pw.some((w) => norm(decodeURIComponent(c.source_url)).includes(w));
  return { ...result, checks: result.checks.map((c) => ((c.status === "fail" && c.evidence === "retailer") || wrongBarnivore(c) ? { id: c.id, status: "unknown", evidence: "none", scope: "this_wine", as_of: "", detail: "", source_url: "", origin: "No source found yet" } : c)) };
}
function scrubShopSugar(result) {
  const c = (result?.checks || []).find((x) => x.id === "sugar_under_1g");
  if (!c || c.evidence !== "third_party" || !/EU nutrition panel shown by/i.test(c.detail || "")) return result;
  return {
    ...result,
    checks: result.checks.map((x) => (x.id === "sugar_under_1g" ? { id: "sugar_under_1g", status: "unknown", evidence: "none", scope: "this_wine", as_of: "", detail: "Unverified: only a shop page lists a sugar figure for this wine.", source_url: "", origin: "No source found yet" } : x)),
    nutrition: { ...(result.nutrition || {}), residual_sugar_g_l: null, sugar_below_g_l: null },
  };
}
// One wine, one entry, even when the producer is named two ways ("Caves
// d'Esclans (Sacha Lichine)" and "Château d'Esclans"). An alias list per wine
// name and year points every spelling at the entry saved first.
const PRODUCER_NOISE = new Set(["chateau", "caves", "cave", "domaine", "domaines", "winery", "wines", "wine", "estate", "estates", "vineyard", "vineyards", "cellars", "cellar", "bodega", "bodegas", "tenuta", "cantina", "cantine", "maison", "family", "organic", "company", "group"]);
const producerTokens = (w) => norm(w.producer).split(" ").filter((t) => t.length >= 4 && !PRODUCER_NOISE.has(t));
const aliasKey = (w) => cacheKey(w).replace(/^[^_]+__.*?__/, "alias__");
async function resolveBrainKey(cache, w) {
  const own = brainKey(w);
  const list = (await cache.get(aliasKey(w)).catch(() => null)) || [];
  const mine = new Set(producerTokens(w));
  const hit = Array.isArray(list) ? list.find((e) => e.k === own) || list.find((e) => (e.p || []).some((t) => mine.has(t))) : null;
  return { key: hit ? hit.k : own, list: Array.isArray(list) ? list : [], known: Boolean(hit && (hit.k !== own || list.some((e) => e.k === own && (e.p || []).join() === [...mine].join()))) };
}
async function rememberAlias(cache, w, key, list) {
  const p = producerTokens(w);
  if (!p.length || list.some((e) => e.k === key && p.every((t) => (e.p || []).includes(t)))) return;
  const mergedP = [...new Set([...(list.find((e) => e.k === key)?.p || []), ...p])];
  await cache.set(aliasKey(w), [...list.filter((e) => e.k !== key), { k: key, p: mergedP }]).catch(() => {});
}
const isKnown = (c) => c && c.evidence !== "typical" && (c.status === "pass" || c.status === "fail");
const topKnown = (r) => ALL_ITEMS.filter((i) => i.top).filter((i) => (r?.checks || []).some((c) => c.id === i.id && isKnown(c))).length;
const NUTRITION_FIELDS = ["abv", "residual_sugar_g_l", "sugar_below_g_l", "calories_5oz", "carbs_5oz", "total_so2_mg_l", "free_so2_mg_l", "ph", "ta_g_l"];

function mergeBrain(fresh, old) {
  if (!old) return { result: fresh, added: 0 };
  let added = 0;
  const keptOld = new Set();
  const oldChecks = new Map((old.checks || []).map((c) => [c.id, c]));
  const checks = (fresh.checks || []).map((c) => {
    const o = oldChecks.get(c.id);
    oldChecks.delete(c.id);
    if (isKnown(c)) {
      if (!isKnown(o)) { added++; return c; }
      // A saved fact is only replaced by equal or stronger evidence: a new
      // estimate never overwrites a figure read from the label or the winery.
      const w = (x) => EVIDENCE[x.evidence]?.weight ?? 0;
      // Two estimates: the saved one stays, so the number does not move from scan to scan.
      if (w(o) > w(c) || (w(o) === w(c) && c.evidence === "estimate")) { keptOld.add(c.id); return o; }
      return c;
    }
    return isKnown(o) ? o : c;
  });
  for (const o of oldChecks.values()) if (isKnown(o)) checks.push(o);
  const n = { ...(fresh.nutrition || EMPTY_NUTRITION) };
  const on = old.nutrition || {};
  // The number shown follows the fact that was kept.
  if (keptOld.has("calories") && on.calories_5oz != null) n.calories_5oz = on.calories_5oz;
  if (keptOld.has("carbs") && on.carbs_5oz != null) n.carbs_5oz = on.carbs_5oz;
  if (keptOld.has("abv") && on.abv != null) n.abv = on.abv;
  if (keptOld.has("sugar_under_1g")) { n.residual_sugar_g_l = on.residual_sugar_g_l ?? null; n.sugar_below_g_l = on.sugar_below_g_l ?? null; if (on.source) n.source = on.source; }
  for (const f of NUTRITION_FIELDS) {
    if (n[f] == null && on[f] != null) n[f] = on[f];
    else if (n[f] != null && on[f] == null) added++;
  }
  if ((!n.source || n.source === "none") && on.source && on.source !== "none") n.source = on.source;
  const wine = { ...fresh.wine };
  for (const k of ["tech_sheet_url", "tech_sheet_vintage", "bottled_by"]) if (!wine[k] && old.wine?.[k]) wine[k] = old.wine[k];
  const hasIng = (x) => Array.isArray(x?.ingredients) && x.ingredients.length && x.source !== "typical";
  if (hasIng(fresh.ingredients) && !hasIng(old.ingredients)) added++;
  const seen = new Set();
  const srcKey = (u) => String(u).replace(/[#?].*$/, "").replace(/\/$/, "").replace(/^https?:\/\/(www\.)?/, "");
  const sources = [...(fresh.sources || []), ...(old.sources || [])].filter((s) => s?.url && !seen.has(srcKey(s.url)) && seen.add(srcKey(s.url))).slice(0, 16);
  return {
    added,
    result: {
      ...fresh,
      wine,
      checks,
      nutrition: n,
      ingredients: hasIng(fresh.ingredients) ? fresh.ingredients : hasIng(old.ingredients) ? old.ingredients : { ...fresh.ingredients, ...(fresh.ingredients?.listed || !old.ingredients?.listed ? {} : { listed: old.ingredients.listed }) },
      ratings: fresh.ratings?.length ? fresh.ratings : old.ratings || fresh.ratings,
      tasting: fresh.tasting || old.tasting || null,
      eu_disclosure: fresh.eu_disclosure?.sugar || !old.eu_disclosure?.sugar ? fresh.eu_disclosure : old.eu_disclosure,
      sources,
      summary: summarize(wine, checks, n),
    },
  };
}

// ---------- main ----------

LABEL_READ_SCHEMA.properties.label_claims = IDENTIFY_SCHEMA.properties.label_claims;

async function runScanInner({ image, image2, mediaType, query, fresh, nobrain }, send, cache) {
  // QR code on the label (usually the EU e-label): read it from the photos
  // (the back label first, where it usually is).
  let qrRaw = (image2 ? await decodeQr(image2) : "") || (image ? await decodeQr(image) : "");
  let qrUrl = /^https?:\/\//i.test(qrRaw) ? qrRaw : "";
  const t0 = Date.now();
  const diag = [];

  // 1. Identify.
  const idContent = [];
  if (image) idContent.push({ type: "image", source: { type: "base64", media_type: mediaType || "image/jpeg", data: image } });
  if (image2) idContent.push({ type: "image", source: { type: "base64", media_type: mediaType || "image/jpeg", data: image2 } });
  idContent.push({ type: "text", text: image ? `Identify this wine.${image2 ? " Photo 1 is the front label, photo 2 the back label." : ""}${query ? ` Shopper note: ${query}` : ""}` : `Identify this wine: ${query}` });
  const id = await runAgent({ diag,
    name: "identify",
    system: IDENTIFY_SYSTEM,
    content: idContent,
    schema: IDENTIFY_SCHEMA,
    tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 1 }],
    send,
    model: SMART_MODEL, deadline: t0 + IDENTIFY_MS,
  });
  if (!id) throw new Error("Could not read that label. Try a clearer photo or type the wine name.");
  // Second try when it gave up without a producer: force a web search and
  // accept a brand (store and private label wines like "Terracotta") as producer.
  if (!(id.wine?.producer || "").trim()) {
    const retry = await runAgent({ diag,
      name: "identify-retry",
      system: IDENTIFY_SYSTEM + `
This is a second try: you MUST run a web search for the exact wine name first. If the name is a brand rather than a winery (store and private label wines, e.g. "Terracotta Pinot Grigio"), use the brand as producer, or the bottler named on retail pages. Also find the brand's own website and this wine's page on it (e.g. terracottawines.com/our-wines/pinot-grigio) for winery_website and product_page_url. Set identified true whenever the input looks like a wine, with your best guess at the producer; identified false only if it is clearly not a wine.`,
      content: idContent,
      schema: IDENTIFY_SCHEMA,
      tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 2 }],
      send,
      model: SMART_MODEL, deadline: Date.now() + IDENTIFY_MS,
    });
    if (retry?.identified) Object.assign(id, retry);
  }
  if (!id.identified) {
    return {
      identified: false,
      wine: { ...id.wine, tech_sheet_url: "", tech_sheet_vintage: "" },
      nutrition: EMPTY_NUTRITION,
      checks: [],
      summary: id.note || "We couldn't identify this wine. Try a clearer photo of the front label, or type the name.",
      sources: [],
    };
  }
  const wine = id.wine;
  // QR code seen by the vision step but not decoded yet: retry on its area.
  if (image && !qrRaw && id.qr_visible) {
    qrRaw = (await decodeQr(image, id.qr_box)) || (image2 ? await decodeQr(image2, id.qr_box) : "");
    qrUrl = /^https?:\/\//i.test(qrRaw) ? qrRaw : "";
  }
  const qrState = !image ? "no_photo" : qrUrl ? "decoded" : qrRaw ? "not_a_link" : id.qr_visible ? "undecoded" : "none";
  diag.push({ name: "qr-state", outcome: `${qrState}${qrRaw ? `: ${qrRaw.slice(0, 120)}` : ""}${qrLastError ? ` (decoder error: ${qrLastError})` : ""}` });
  // Text sources scanned by the certification recognizer.
  const markSources = [];
  {
    // Label marks from the photo, plus the wine's own name (e.g. "Bonny Bio").
    const labelText = [...(Array.isArray(id.label_marks) ? id.label_marks : []), image ? wine.name : ""].filter(Boolean).join(" | ");
    if (labelText) markSources.push({ label: "Label", text: labelText, url: "", scope: "this_wine" });
  }
  send({ type: "status", text: `Found ${[wine.producer, wine.name].filter(Boolean).join(" ")}` });

  // 2. Shared brain. Served unless this is a rescan, the stored answer is
  // thin (under 4 of the top 10 known), or it is partial and over a day old;
  // in those cases the full research runs and is merged into it.
  let key = brainKey(wine);
  let prior = null;
  if (cache && !nobrain && key.replace(/_/g, "")) {
    const res = await resolveBrainKey(cache, wine);
    if (res.key !== key) diag.push({ name: "brain-alias", outcome: `${key} -> ${res.key}` });
    key = res.key;
    await rememberAlias(cache, wine, key, res.list);
    prior = await cache.get(key).catch(() => null);
    // Saved under the older key style (brand words inside the wine name): still found, and saved under the new key from now on.
    if (!prior?.result) prior = await cache.get(cacheKeyOld(wine).replace(/^[^_]+__/, "brain__")).catch(() => null);
    if (prior?.result) prior = { ...prior, result: scrubShopNegatives(scrubShopSugar(prior.result)) };
    if (!prior?.result) {
      // Seed from the older per-version cache, so earlier scans are not lost.
      const old = await cache.get(cacheKey(wine)).catch(() => null);
      prior = old?.result ? { first_at: old.cached_at, updated_at: old.cached_at, scans: 1, result: old.result } : null;
    }
    // A thin entry is researched again at most once a week (each new research costs money and rarely finds more the same day).
    const thin = prior && ((prior.rev || 0) < BRAIN_REV || (topKnown(prior.result) < 4 && Date.now() - (prior.updated_at || 0) > 7 * 864e5));
    const stale = prior?.result?.partial && Date.now() - (prior.updated_at || 0) > 864e5;
    diag.push({ name: "brain", outcome: !prior ? "new wine" : fresh ? "rescan requested" : thin ? ((prior.rev || 0) < BRAIN_REV ? "saved before the latest fixes, researching again" : "thin entry, researching again") : stale ? "partial entry over a day old, researching again" : `hit (${prior.scans || 1} scans)` });
    if (prior && !fresh && !thin && !stale) {
      send({ type: "status", text: "Found it in our shared wine brain" });
      const brain = { first_at: prior.first_at, updated_at: prior.updated_at, scans: prior.scans || 1 };
      return applyLabelClaims({ ...prior.result, cached: true, brain, debug: [...diag, ...(prior.result.debug || [])] }, id.label_claims, image);
    }
  }

  // 3. Parallel lookups.
  send({ type: "status", text: "Checking the tech sheet, farming and vegan status" });
  const site = id.winery_website, page = id.product_page_url;
  // The wine's own product page on the winery site often states harvesting
  // ("Vinification: manual harvest"). Read the page the first step found, and
  // also look the wine up in the winery site's own search (WordPress sites
  // expose it), then keep only pages that are really this wine.
  const productPages = (async () => {
    const urls = [];
    if (page) urls.push(page);
    try {
      if (site) {
        const origin = new URL(site).origin;
        const words = norm(`${wine.name}`).split(" ").filter((w) => w.length > 2);
        const need = STYLE_WORDS.filter((w) => REQUIRED_STYLE.has(w) && words.includes(w));
        const sr = new URL("/wp-json/wp/v2/search", origin);
        sr.searchParams.set("search", words.slice(0, 4).join(" "));
        sr.searchParams.set("per_page", "12");
        sr.searchParams.set("_fields", "title,url");
        const res = await fetch(sr, { signal: AbortSignal.timeout(7000), headers: { "User-Agent": "Mozilla/5.0 (compatible; WineBabeScanner/1.0)", Accept: "application/json" } });
        if (res.ok) {
          const list = (await res.json()).filter((r) => r && typeof r.url === "string");
          const scored = list.map((r) => {
            const t = new Set(norm(`${r.title?.rendered || r.title || ""} ${decodeURIComponent(new URL(r.url).pathname)}`).split(" "));
            const hit = words.filter((w) => t.has(w)).length;
            const styleOk = need.every((w) => t.has(w));
            const prod = /prodotto|product|wine|vino|vin\b|weine/i.test(r.url) ? 1 : 0;
            const lang = /\/(de|fr|es|ru|zh)\//.test(r.url) ? -1 : 0;
            return { url: r.url, score: hit + prod + lang, styleOk };
          }).filter((r) => r.styleOk && r.score >= Math.max(1, Math.ceil(words.length * 0.5))).sort((a, b) => b.score - a.score);
          for (const r of scored.slice(0, 2)) if (!urls.includes(r.url)) urls.push(r.url);
        }
      }
    } catch {}
    const out = await Promise.all(urls.slice(0, 3).map(async (url) => ({ url, text: await pageText(url, 9000).catch(() => "") })));
    return out.filter((x) => x.text);
  })();
  const ask = (text) => [{ type: "text", text }];
  let deadline = Date.now() + LOOKUP_MS;
  const tLook = Date.now();
  const webTools = (searches, fetches) => [
    { type: "web_search_20250305", name: "web_search", max_uses: searches },
    { type: "web_fetch_20250910", name: "web_fetch", max_uses: fetches },
  ];

  // Tech sheet: three routes at once. Fast routes (product page links and
  // the WordPress media search) need no AI; a one search lookup for the PDF
  // runs alongside in case the fast routes find nothing.
  let producerOrigin = "";
  let sheetNumsSeen = null;
  // Started up front so it runs alongside everything else.
  // The research packet (see gatherEvidence). When it works it replaces the
  // separate search agents; if it cannot run, each lookup falls back to its
  // older agent.
  const packetOn = HAS_UNLOCKER && !usageScope.getStore()?.noPacket;
  const evid = packetOn ? (async () => {
    // The research window starts again once the packet is gathered, so the
    // tech sheet reads that follow are not cut short by the page fetching.
    const reopen = () => { deadline = Math.max(deadline, Date.now() + LOOKUP_MS); };
    try {
      const packet = await gatherEvidence(wine, site, diag);
      if (!packet.pages.length && !packet.serp.length) { reopen(); diag.push({ name: "packet", outcome: "no results, using the search agents" }); return null; }
      const out = await readEvidence(wine, packet, diag, send, Date.now() + 35000);
      reopen();
      if (!out) { diag.push({ name: "packet", outcome: "evidence read failed, using the search agents" }); return null; }
      return { packet, out };
    } catch (err) { reopen(); diag.push({ name: "packet", outcome: `error ${String(err.message || err).slice(0, 120)}, using the search agents` }); return null; }
  })() : null;
  const viaPacket = (pick, legacy) => (evid ? evid.then((e) => (e ? pick(e) : legacy())) : legacy());
  const nutritionSearch = viaPacket((e) => ({ pages: [], ...e.out.nutrition }), () => runAgent({ diag,
    name: "nutrition-search", model: lookupModel(), system: NUTRITION_SEARCH_SYSTEM, schema: NUTRITION_SCHEMA, send, deadline: deadline - 4000,
    content: ask(`Wine: ${wineLine(wine)}. Winery website: ${site || "unknown"}. Search exactly: ${brandAndName(wine)} nutrition facts`),
    tools: webTools(2, 1),
  }));

  // ABV comes from the tech sheet, the label and the nutrition lookup: no separate search.
  const abvLookup = Promise.resolve(null);

  const techLookup = async () => {
    const sheetAgent = () => runAgent({ diag,
      name: "sheet-search", model: lookupModel(), system: SHEET_SEARCH_SYSTEM, schema: PDF_URLS_SCHEMA, send, deadline: Date.now() + 25000,
      content: ask(`Wine: ${wineLine(wine)}. Winery website: ${site || "unknown"}. Search exactly: ${brandAndName(wine)} tech specs`),
      tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 1 }],
    });
    const searched = viaPacket((e) => (e.packet.pdfUrls.length ? { pdf_urls: e.packet.pdfUrls } : sheetAgent()), sheetAgent);
    // Gather candidates from all routes, rank them together, then download
    // the best ones in order until one works.
    const tFast = Date.now();
    const fast = await findTechCandidates(wine, page, site, diag);
    diag.push({ name: "sheet-fast", ms: Date.now() - tFast, outcome: `${fast.filter((l) => /\.pdf/i.test(l.url)).length} pdf links` });
    let ranked = rankPdfs(fast, wine, site);
    let searchPool = [];
    let searchSeen = [];
    const fullName = norm(wine.name).split(" ").filter((w) => w.length > 2).length;
    if (!(ranked[0] && ranked[0].matched >= fullName)) {
      // No exact match from the fast routes: add the web search results.
      const found = await searched;
      const searchUrls = (found?.pdf_urls || []).filter((u) => /^https?:\/\//.test(u)).slice(0, 5);
      diag.push({ name: "sheet-search-urls", outcome: JSON.stringify(searchUrls).slice(0, 400) });
      searchSeen = searchUrls;
      // No winery site from identify: if a search result is on the producer's
      // own domain, run the fast routes on that domain too.
      let extra = [];
      if (!page && !site) {
        const prod = norm(wine.producer).split(" ").filter((w) => w.length > 3);
        const own = searchUrls.find((u) => { try { const h = new URL(u).hostname.toLowerCase(); return prod.some((w) => h.includes(w)); } catch { return false; } });
        if (own) {
          const origin = new URL(own).origin;
          producerOrigin = origin;
          extra = await findTechCandidates(wine, null, origin, diag);
          diag.push({ name: "sheet-fast-producer-domain", outcome: `${origin}: ${extra.filter((l) => /\.pdf/i.test(l.url)).length} pdf links` });
        }
      }
      ranked = rankPdfs([...fast, ...extra, ...searchUrls.map((url) => ({ url, text: "" }))], wine, site || (extra.length ? extra[0].url : ""));
      // Only truly unnamed files (no wine words in the file name) get a text
      // check; named files were judged by the ranking rules already.
      searchPool = searchUrls.filter((u) => {
        if (!/\.pdf(\?|$)/i.test(u)) return false;
        let f = u.split("/").pop();
        try { f = decodeURIComponent(f); } catch {}
        const fw = new Set(norm(f).split(" "));
        return !norm(wine.name).split(" ").filter((w) => w.length > 2).some((w) => fw.has(w));
      });
    }
    diag.push({ name: "sheet-ranked", outcome: JSON.stringify(ranked.slice(0, 3).map((r) => `${r.score.toFixed(1)} ${r.url}`)).slice(0, 600) });
    // Download the best ranked PDFs in order; for unhelpfully named search
    // results (e.g. 394499-untitled.pdf), keep one whose text names the wine.
    const nameWords = norm(wine.name).split(" ").filter((w) => w.length > 2);
    const prodWords = norm(wine.producer).split(" ").filter((w) => w.length > 2);
    const year = /^\d{4}$/.test(String(wine.vintage || "")) ? String(wine.vintage) : "";
    const textMatch = async (url, needYear) => {
      if (Date.now() > deadline - 6000) return null;
      send({ type: "fetch", text: url });
      const got = await fetchPdf(url, 6000);
      if (!got.data) { diag.push({ name: "sheet-download", outcome: `${got.error}: ${url}`.slice(0, 300) }); return null; }
      const textNorm = norm(await pdfText(got.data));
      const words = new Set(textNorm.split(" "));
      const hits = nameWords.filter((w) => words.has(w)).length;
      const styleNeeded = STYLE_WORDS.filter((w) => REQUIRED_STYLE.has(w) && norm(wine.name).split(" ").includes(w));
      const ok = prodWords.some((w) => words.has(w)) && hits >= Math.ceil(nameWords.length * 0.5) &&
        styleNeeded.every((w) => words.has(w)) && (!needYear || words.has(needYear));
      diag.push({ name: "sheet-text-check", outcome: `${ok ? "match" : "no match"} (${hits}/${nameWords.length}${needYear ? `, vintage ${needYear}` : ""}): ${url}`.slice(0, 300) });
      return ok ? { url, data: got.data } : null;
    };
    const download = async (rankedList, pool) => {
      const tried = new Set(rankedList.slice(0, 3).map((c) => c.url));
      const unranked = pool.filter((u) => !tried.has(u)).slice(0, 2);
      // Top pick is named for a different vintage: first look for an unnamed
      // file whose text has the right vintage.
      const top = rankedList[0];
      let topName = top ? top.url.split("/").pop() : "";
      try { topName = decodeURIComponent(topName); } catch {}
      const topYears = topName.match(/\b(19|20)\d{2}\b/g) || [];
      if (year && top && topYears.length && !topYears.includes(year)) {
        for (const url of unranked) {
          const hit = await textMatch(url, year);
          if (hit) return hit;
        }
      }
      for (const c of rankedList.slice(0, 3)) {
        if (Date.now() > deadline - 4000) return null;
        send({ type: "fetch", text: c.url });
        const got = await fetchPdf(c.url, 6000);
        if (got.data) return { url: c.url, data: got.data };
        diag.push({ name: "sheet-download", outcome: `${got.error}: ${c.url}`.slice(0, 300) });
      }
      for (const url of unranked) {
        const hit = await textMatch(url, "");
        if (hit) return hit;
      }
      return null;
    };
    let sheet = await download(ranked, searchPool);

    // Nothing usable and time left: one more search with different wording.
    if (!sheet && Date.now() < deadline - 10000) {
      let host = "";
      try { host = new URL(site).hostname.replace(/^www\./, ""); } catch {}
      const retry = await runAgent({ diag,
        name: "sheet-search-2", model: lookupModel(), system: SHEET_SEARCH_SYSTEM, schema: PDF_URLS_SCHEMA, send, deadline: deadline - 5000,
        content: ask(`Wine: ${wineLine(wine)}. Winery website: ${site || "unknown"}. A first search found nothing usable${searchSeen.length ? ` (already tried: ${searchSeen.join(", ")})` : ""}. Use different wording this time, for example "${wine.producer} ${wine.name} fact sheet pdf"${host ? ` or site:${host} pdf` : ""}.`),
        tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 1 }],
      });
      const urls2 = (retry?.pdf_urls || []).filter((u) => /^https?:\/\//.test(u) && !searchSeen.includes(u)).slice(0, 5);
      diag.push({ name: "sheet-search-2-urls", outcome: JSON.stringify(urls2).slice(0, 400) });
      if (urls2.length) sheet = await download(rankPdfs(urls2.map((url) => ({ url, text: "" })), wine, site), urls2.filter((u) => /\.pdf(\?|$)/i.test(u)));
    }
    // The winery page the tasting lookup found often links the tech sheet PDF
    // (e.g. terracottawines.com/our-wines/pinot-grigio -> DOWNLOAD PDF).
    if (!sheet) {
      const t = cleanTasting(await tastingLookup);
      if (t?.source_url) {
        const tp = await findPageLinks(t.source_url).catch(() => ({ error: "failed" }));
        const links = tp.error ? [] : tp.links || [];
        const ranked2 = rankPdfs(links, wine, t.source_url);
        diag.push({ name: "sheet-tasting-page", outcome: `${links.length} links, ${ranked2.length} ranked: ${t.source_url}`.slice(0, 300) });
        if (ranked2.length) sheet = await download(ranked2, []);
      }
    }
    if (!sheet) {
      // No PDF: read the winery's (or importer's) own spec page instead.
      const ns = await nutritionSearch;
      // Spec pages from the "tech specs" search on the producer's own domain
      // come first, then winery / importer pages from the nutrition search.
      const prodW = norm(wine.producer).split(" ").filter((w) => w.length > 3);
      const onProducerSite = (u) => {
        try {
          const h = new URL(u).hostname.toLowerCase();
          return prodW.some((w) => h.includes(w)) || (site && h.endsWith(new URL(site).hostname.replace(/^www\./, "")));
        } catch { return false; }
      };
      const ownSpec = searchSeen
        .filter((u) => !/\.pdf(\?|$)/i.test(u))
        .find((u) => { try { const h = new URL(u).hostname.toLowerCase(); return prodW.some((w) => h.includes(w)) || (site && h.endsWith(new URL(site).hostname.replace(/^www\./, ""))); } catch { return false; } });
      const specPage = (ownSpec && { url: ownSpec, kind: "winery" })
        || (ns?.pages || []).find((p) => p.kind === "winery" && onProducerSite(p.url))
        || (ns?.pages || []).find((p) => p.kind === "importer");
      if (!specPage) return null;
      send({ type: "fetch", text: specPage.url });
      const text = await pageText(specPage.url);
      if (text) markSources.push({ label: "Winery page", text, url: specPage.url, scope: "this_wine" });
      diag.push({ name: "spec-page", outcome: `${text.length} chars (${specPage.kind}): ${specPage.url}`.slice(0, 300) });
      if (text.length < 300) return null;
      // A homepage or a page that does not name the wine is not its spec page.
      let path = "/";
      try { path = new URL(specPage.url).pathname; } catch {}
      const specWords = new Set(norm(text).split(" "));
      const specHits = norm(wine.name).split(" ").filter((w) => w.length > 2 && specWords.has(w)).length;
      const needHits = Math.ceil(norm(wine.name).split(" ").filter((w) => w.length > 2).length * 0.6);
      if (path === "/" || path === "" || specHits < needHits) {
        diag.push({ name: "spec-page-rejected", outcome: `${path === "/" ? "homepage" : `names ${specHits}/${needHits} wine words`}: ${specPage.url}`.slice(0, 300) });
        return null;
      }
      send({ type: "status", text: "Reading the winery's spec page" });
      return runAgent({ diag,
        name: "tech-page", system: sheetPrompt(wine), schema: agentSchema(SHEET_IDS, true), send,
        model: READ_MODEL, deadline: Math.max(deadline, Date.now() + 9000),
        content: [{ type: "text", text: `Text of the ${specPage.kind}'s page for this wine at ${specPage.url} (not a lab sheet: use evidence "winery" for stated figures, not "lab"). Only use figures that are clearly for this wine.\n\n<page>\n${text}\n</page>\n\nFill the items. tech_sheet_url is "" unless the page is a technical sheet.` }],
      });
    }
    send({ type: "status", text: "Reading the tech sheet" });
    const text = await pdfText(sheet.data);
    if (text) markSources.push({ label: "Tech sheet", text, url: sheet.url, scope: "this_wine" });
    diag.push({ name: "sheet-text", outcome: `${text.length} chars` });
    // The PDF itself goes to the model with the extracted text, so seals and
    // logos (vegan, organic, no added sulfites) that are pictures are read too.
    const pdfSmall = sheet.data && sheet.data.length < 4_000_000;
    const content = text.length >= 200
      ? [...(pdfSmall ? [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: sheet.data } }] : []),
         { type: "text", text: `${pdfSmall ? "The winery's tech sheet is attached, with its extracted text below" : "Text extracted from the winery's tech sheet"} (${sheet.url}). Labels and values may sit in separate columns; match them in order. ${SEALS_NOTE}\n\n<tech_sheet>\n${text}\n</tech_sheet>\n\nFill the items. tech_sheet_url is ${sheet.url}.` }]
      : [
          { type: "document", source: { type: "base64", media_type: "application/pdf", data: sheet.data } },
          { type: "text", text: `This is the winery's tech sheet, from ${sheet.url}. Read it and fill the items. tech_sheet_url is that url.` },
        ];
    const read = await runAgent({ diag,
      name: "tech", system: sheetPrompt(wine), schema: agentSchema(SHEET_IDS, true), send, content,
      model: READ_MODEL, deadline: Math.max(deadline, Date.now() + 18000),
    });
    // Backstop: numbers read from the sheet text in code fill anything the
    // model left out (sulfites, sugar), so a lab figure is never lost.
    const nums = sheetNumbers(text);
    sheetNumsSeen = { ...nums, url: sheet.url };
    const hh = String(text || "").match(HAND_HARVEST_RE);
    if (hh) sheetNumsSeen.handHarvest = hh[0];
    if (Object.keys(nums).length) {
      const out = read || { checks: [], sources: [], nutrition: { ...EMPTY_NUTRITION }, tech_sheet_url: sheet.url, tech_sheet_vintage: "" };
      out.nutrition = out.nutrition || { ...EMPTY_NUTRITION };
      const filled = [];
      if (out.nutrition.total_so2_mg_l == null && nums.so2_total) { out.nutrition.total_so2_mg_l = nums.so2_total.value; filled.push(`SO2 ${nums.so2_total.text}`); }
      if (out.nutrition.free_so2_mg_l == null && nums.so2_free) { out.nutrition.free_so2_mg_l = nums.so2_free.value; filled.push(`free SO2 ${nums.so2_free.text}`); }
      if (out.nutrition.residual_sugar_g_l == null && nums.rs) { out.nutrition.residual_sugar_g_l = nums.rs.value; if (!out.nutrition.source || out.nutrition.source === "none") out.nutrition.source = "lab"; filled.push(`sugar ${nums.rs.text}`); }
      if (nums.so2_total && !(out.checks || []).some((c) => c.id === "sulfites" && c.status === "pass")) {
        out.checks = (out.checks || []).filter((c) => c.id !== "sulfites");
        out.checks.push({ id: "sulfites", status: "pass", evidence: "lab", scope: "this_wine", as_of: "", detail: `Tech sheet: total SO2 ${nums.so2_total.text} mg/L${nums.so2_free ? `, free ${nums.so2_free.text} mg/L` : ""}.`, source_url: sheet.url });
        filled.push("sulfites check");
      }
      if (!out.tech_sheet_url) out.tech_sheet_url = sheet.url;
      diag.push({ name: "sheet-numbers", outcome: `${JSON.stringify(Object.fromEntries(Object.entries(nums).map(([k, v]) => [k, v.text])))}${filled.length ? `; filled ${filled.join(", ")}` : ""}`.slice(0, 300) });
      return out;
    }
    return read;
  };

  const barnivoreLookup = async () => {
    const bvAgent = () => runAgent({ diag,
      name: "barnivore-find", model: lookupModel(), system: BARNIVORE_FIND_SYSTEM, schema: URL_SCHEMA, send, deadline: Date.now() + 15000,
      content: ask(`Producer: ${wine.producer}. Country: ${wine.country || "unknown"}.`),
      tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 1 }],
    }).catch(() => null);
    // The code search finds most entries; when it finds none, one small search agent looks (as the old flow did).
    const found = await (await viaPacket((e) => (e.packet.barnivoreUrl ? { url: e.packet.barnivoreUrl } : bvAgent()), bvAgent));
    if (!found?.url) return null;
    const bv = await readBarnivore(found.url);
    diag.push({ name: "barnivore", outcome: bv.error ? `${bv.error}: ${found.url}` : `${bv.status} (${bv.as_of}): ${found.url}` });
    // Only Barnivore's wine entries count (its beer or liquor entry for a
    // store brand says nothing about this wine).
    if (/barnivore\.com\/(beer|liquor)\//i.test(found.url)) { diag.push({ name: "barnivore-skipped", outcome: `not a wine entry: ${found.url}` }); return null; }
    return bv.error || bv.status === "unknown" ? null : bv;
  };

  // Second pass when the first finds nothing: many winery sites block
  // fetching, but the importer usually publishes the same notes.
  const ingredientsLookup = viaPacket((e) => e.out.ingredients, () => runAgent({ diag,
    name: "ingredients", model: lookupModel(), system: INGREDIENTS_SYSTEM, schema: INGREDIENTS_SCHEMA, send, deadline,
    content: ask(`Wine: ${wineLine(wine)}. Search exactly: ${brandAndName(wine)} ingredients`),
    tools: webTools(1, 1),
  }).catch(() => null));

  // Claims published online (brand, winery, distributor, retailers).
  const claimsLookup = viaPacket((e) => ({ claims: e.out.claims.filter((c) => c.source_kind !== "certifier").map((c) => ({ ...c })).concat(e.out.claims.filter((c) => c.source_kind === "certifier").map((c) => ({ ...c, source_kind: "winery" }))) }), () => runAgent({ diag,
    name: "online-claims", model: lookupModel(), system: ONLINE_CLAIMS_SYSTEM, schema: ONLINE_CLAIMS_SCHEMA, send, deadline,
    content: ask(`Wine: ${wineLine(wine)}. Brand / winery website: ${site || "unknown"}.\nSearch exactly:\n1. ${brandAndName(wine)} non GMO vegan gluten free\n2. ${brandAndName(wine)} organic sustainable no added sugar flavors`),
    tools: webTools(2, 3),
  }).catch(() => null));

  // Label photos posted online (distributors, importers, shops): find the
  // pages, pull the label images, and read them like a bottle photo.
  const onlineLabelLookup = (async () => {
    const found = await await viaPacket((e) => ({ pages: e.packet.labelPages.map((url) => ({ url, kind: "retailer" })), image_urls: [] }), () => runAgent({ diag,
      name: "label-pages", model: lookupModel(), system: LABEL_PAGES_SYSTEM, schema: LABEL_PAGES_SCHEMA, send, deadline: deadline - 9000,
      content: ask(`Wine: ${wineLine(wine)}. Brand / winery website: ${site || "unknown"}.\nSearch exactly:\n1. ${brandAndName(wine)} back label
2. ${brandAndName(wine)} distributor tech sheet`),
      tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 2 }],
    }).catch(() => null));
    if (!found) return null;
    const wfPages = (await wfLookup).map((url) => ({ url, kind: "retailer" }));
    const pages = [...wfPages, ...(found.pages || [])].filter((p) => /^https?:\/\//.test(p.url)).filter((p, i, a) => a.findIndex((q) => q.url === p.url) === i).slice(0, 7);
    // Every outside fetch in this step is capped: one hanging site must not hold the scan.
    const cap = (pr, ms, fb) => Promise.race([Promise.resolve(pr).catch(() => fb), new Promise((r) => setTimeout(() => r(fb), ms))]);
    const lists = await Promise.all(pages.map((p) => cap(pageLabelImages(p.url), 9000, { images: [], pdfs: [] })));
    const cands = [
      ...(found.image_urls || []).filter((x) => /^https?:\/\//.test(x)).map((url) => ({ url, score: 2.5, page: "" })),
      ...lists.flatMap((l) => l.images),
    ];
    // Tech sheets linked from those pages: read their text.
    // The sheet saved for this wine on an earlier scan is always read again.
    const knownSheet = /\.pdf(\?|$)/i.test(prior?.result?.wine?.tech_sheet_url || "") ? [{ url: prior.result.wine.tech_sheet_url, page: "" }] : [];
    const pdfAll = [...new Map([...knownSheet, ...lists.flatMap((l) => l.pdfs)].map((p) => [p.url, p])).values()].slice(0, 4);
    const read4 = (await Promise.all(pdfAll.map((p) => cap((async () => { const got = await fetchPdf(p.url, 8000); return got.data ? { ...p, data: got.data, text: await pdfText(got.data) } : null; })(), 10000, null))))
      .filter((x) => x && x.text && x.text.length > 200);
    // Keep only sheets for THIS wine: the grape or wine name must appear in
    // the sheet, and a sheet naming a different variety or style is dropped
    // (a brand's Red Blend sheet is not its Pinot Noir).
    const sheets = read4.map((x) => ({ ...x, fit: sheetFits(x.text, x.url, wine) })).filter((x) => x.fit > 0).sort((a, b) => b.fit - a.fit).slice(0, 1);
    if (pdfAll.length) diag.push({ name: "store-sheets", outcome: `kept ${sheets.map((x) => x.url).join(" , ") || "none"} of ${read4.length} read (${read4.map((x) => `${x.url.split("/").pop()}=${sheetFits(x.text, x.url, wine)}`).join(", ")})`.slice(0, 400) });
    const seenImg = new Set();
    const picked = cands.sort((a, b) => b.score - a.score).filter((c) => !seenImg.has(c.url) && seenImg.add(c.url)).slice(0, 8);
    const imgs = (await Promise.all(picked.map(async (c) => ({ ...c, img: await cap(fetchImage(c.url), 8000, null) })))).filter((c) => c.img).slice(0, 4);
    diag.push({ name: "label-images", outcome: `${imgs.length}/${picked.length} from ${pages.length} pages: ${imgs.map((c) => c.url).join(" , ")}`.slice(0, 400) });
    if (!imgs.length && !sheets.length) return null;
    const sheetText = sheets.map((x) => `Tech sheet (${x.url}):\n${x.text.slice(0, 5000)}`).join("\n\n");
    const read = await runAgent({ diag,
      name: "label-read", model: lookupModel(), system: LABEL_READ_SYSTEM, schema: LABEL_READ_SCHEMA, send, deadline: Math.max(deadline, Date.now() + 22000),
      content: [...imgs.map((c) => ({ type: "image", source: { type: "base64", ...c.img } })), ...sheets.filter((x) => x.data && x.data.length < 4_000_000).map((x) => ({ type: "document", source: { type: "base64", media_type: "application/pdf", data: x.data } })), { type: "text", text: `${sheets.length ? `${SEALS_NOTE} ` : ""}Wine: ${wineLine(wine)}. Read these ${imgs.length ? "label photos" : ""}${imgs.length && sheets.length ? " and " : ""}${sheets.length ? "tech sheets found on store and distributor pages (treat what they state like a label)" : ""}.${sheetText ? `\n\n${sheetText}` : ""}` }],
      tools: [],
    }).catch(() => null);
    if (!read?.this_wine) return null;
    const sheetNums = sheets.length ? { ...sheetNumbers(sheets[0].text), url: sheets[0].url } : null;
    // QR codes on the label photos (JPEG only).
    const qrUrls = (await Promise.all(imgs.filter((c) => c.img.media_type === "image/jpeg" && c.img.data.length < 2_000_000).map((c) => decodeQr(c.img.data)))).filter((q) => /^https?:\/\//i.test(q));
    if (qrUrls.length) diag.push({ name: "label-photo-qr", outcome: qrUrls.join(" , ").slice(0, 300) });
    let host = "";
    const first = imgs[0] || sheets[0];
    try { host = new URL(first.page || first.url).hostname.replace(/^www\./, ""); } catch {}
    return { claims: read.label_claims, qrUrls, sheetNums, src: { name: imgs.length ? `Label photo on ${host}` : `Tech sheet on ${host}`, url: first.page || first.url } };
  })().catch(() => null);

  // Walmart and Whole Foods list full ingredient panels for many wines.
  const wfLookup = viaPacket(() => [], () => runAgent({ diag,
    name: "wholefoods-find", model: lookupModel(), schema: URL_LIST_SCHEMA, send, deadline,
    system: `Find this exact wine's product page on Whole Foods Market (wholefoodsmarket.com/grocery/product/...). Same brand, same wine and variety (a brand's Chardonnay page is not its Pinot Noir). Return up to 2 urls, best first; empty if none.`,
    content: ask(`Wine: ${wineLine(wine)}. Search: ${brandAndName(wine)}`),
    tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 1, allowed_domains: ["wholefoodsmarket.com"] }],
  }).then((r) => (r?.urls || []).filter((u) => /wholefoodsmarket\.com\/(grocery\/)?product\//.test(u)).slice(0, 2)).catch(() => []));

  const GROCER_SEARCH_DOMAINS = ["wholefoodsmarket.com", "thrivemarket.com", "walmart.com", "target.com", "kroger.com", "totalwine.com", "wegmans.com", "albertsons.com", "safeway.com", "publix.com", "meijer.com", "heb.com", "instacart.com", "freshdirect.com", "bevmo.com", "traderjoes.com", "sprouts.com", "amazon.com"];
  const runGrocers = () => runAgent({ diag,
    name: "ingredients-grocers", model: lookupModel(), system: INGREDIENTS_SYSTEM + `
This run is for big grocers and liquor stores: ${GROCER_NAMES}. Whole Foods and Thrive Market usually show the full ingredient panel, so look there first. Find this exact wine's product pages on those stores and their Ingredients section; fetch a page to read the panel. Source is "retailer" with that page as source_url. In product_urls list every product page for this exact wine you found on those stores (best ingredient panel first, Whole Foods first), even when you could not read them.`,
    schema: GROCER_INGREDIENTS_SCHEMA, send, deadline,
    content: ask(`Wine: ${wineLine(wine)}. Search exactly:\n1. ${brandAndName(wine)} whole foods market ingredients\n2. ${brandAndName(wine)} ingredients walmart target kroger`),
    tools: [{ ...webTools(2, 3)[0], allowed_domains: GROCER_SEARCH_DOMAINS }, webTools(2, 3)[1]],
  }).catch(() => null).then(async (g0) => {
    // A search limited to Whole Foods' own site finds its page far more
    // reliably than a general search; add what it finds first.
    const wf = await wfLookup;
    const g = g0 || { found: false, ingredients: [], source: "none", source_url: "", product_urls: [] };
    if (wf?.length) g.product_urls = [...wf, ...(g.product_urls || [])];
    // Grocers block plain fetches: read up to 3 store pages through Bright
    // Data at once (Whole Foods first) and take the first full ingredient panel.
    if (!g || (g.found && (g.ingredients || []).length >= 2)) return g;
    if (!HAS_UNLOCKER) return g;
    const urls = [...new Set([...(g.product_urls || []), g.source_url].filter((u) => { try { return HARD_SHOPS.test(new URL(u).hostname); } catch { return false; } }))]
      // Whole Foods and Thrive first; Kroger last (Bright Data rarely gets it in time).
      .sort((x, y) => (Number(/wholefoodsmarket|thrivemarket/.test(y)) - Number(/wholefoodsmarket|thrivemarket/.test(x))) || (Number(/kroger/.test(x)) - Number(/kroger/.test(y)))).slice(0, 3);
    if (!urls.length) return g;
    // Bright Data takes 20 to 35 s on some store pages.
    const texts = await Promise.all(urls.map(async (u) => ({ u, text: await pageText(u, 28000) })));
    diag.push({ name: "grocer-unlocked", outcome: texts.map((x) => `${x.text.length}c ${/ingredients?\s*:/i.test(x.text) ? "with ingredients" : "no ingredients"}: ${x.u}`).join(" | ").slice(0, 500) });
    for (const x of texts.filter((t) => /ingredient/i.test(t.text)).sort((p, q) => Number(/ingredients?\s*:/i.test(q.text)) - Number(/ingredients?\s*:/i.test(p.text)))) {
      const read = await runAgent({ diag,
        name: "ingredients-grocer-read", model: lookupModel(), system: INGREDIENTS_SYSTEM, schema: INGREDIENTS_SCHEMA, send, deadline: Math.max(deadline, Date.now() + 10000),
        content: ask(`Wine: ${wineLine(wine)}. Read the ingredient list from this product page (${x.u}). Source "retailer", source_url that page. If the page is for a different wine, found false.\n\n${x.text.slice(0, 9000)}`),
        tools: [],
      }).catch(() => null);
      if (read?.found && (read.ingredients || []).length >= 2) return { ...read, source: "retailer", source_url: x.u };
    }
    return g;
  });
  // The grocer search only runs when the winery's own ingredient search found no list.
  // Research packet mode: the grocer pages are found by code (no search agent)
  // and read through Bright Data: Whole Foods first, then Walmart, Total Wine, Target and the rest.
  let storeListed = null;
  const storePagesRead = [];
  const runGrocersCode = async () => {
    const nm = brandAndName(wine);
    const [a, b, c] = await Promise.all([
      serpSearch(`${nm} site:wholefoodsmarket.com`),
      serpSearch(`${nm} ingredients walmart OR "total wine" OR target`),
      serpSearch(`${nm} site:totalwine.com OR site:walmart.com`),
    ]);
    const words = norm(wine.name).split(" ").filter((w) => w.length > 2);
    const cands = [];
    for (const r of [...a, ...b, ...c]) {
      const u = await resolveResultUrl(r.url);
      let h = "";
      try { h = new URL(u).hostname; } catch { continue; }
      if (!HARD_SHOPS.test(h) || /kroger|instacart|amazon/i.test(h)) continue;
      const hay = norm(`${r.title} ${decodeURIComponent(u)}`);
      if (words.length && !words.some((w) => hay.includes(w))) continue;
      // The store page must be this brand's wine, not another brand's wine of the same grape.
      const pt = producerTokens(wine);
      if (pt.length && !pt.some((w) => hay.includes(w))) continue;
      if (!cands.includes(u)) cands.push(u);
    }
    const rankS = (u) => (/wholefoodsmarket/.test(u) ? 0 : /walmart/.test(u) ? 1 : /totalwine/.test(u) ? 2 : /target/.test(u) ? 3 : 4);
    // Per store, the page whose address has the fewest words beyond this wine's own name
    // (so not the Reserve, the alcohol removed version or a category page).
    const own = new Set(norm(`${wine.producer} ${wine.name} ${wine.grapes || ""} ${wine.region || ""} ${wine.country || ""}`).split(" "));
    const GENERIC = new Set(["wine", "wines", "red", "white", "rose", "ml", "750ml", "750", "bottle", "abv", "ip", "p", "grocery", "product", "glass", "the", "of", "and", "blush", "sparkling", "champagne", "blend"]);
    const extras = (u) => { let path = ""; try { path = decodeURIComponent(new URL(u).pathname); } catch {} return norm(path).split(" ").filter((t) => t.length > 2 && !/^\d+$/.test(t) && !own.has(t) && !GENERIC.has(t)).length + (/\/(s|c|search|reviews)\b|\/b\//.test(path) ? 5 : 0); };
    const best = new Map();
    for (const u of cands) { const h = hostOf(u).replace(/^business\./, ""); if (!best.has(h) || extras(u) < extras(best.get(h))) best.set(h, u); }
    const urls = [...best.values()].sort((x, y) => rankS(x) - rankS(y)).slice(0, 3);
    diag.push({ name: "grocer-pages", outcome: urls.join(" , ").slice(0, 400) || "none found" });
    if (!urls.length) return null;
    // Each store is read the way that works for it through Bright Data:
    // Walmart and most stores as a US visitor in text mode; Total Wine and
    // Target through Bright Data's own product feeds for those stores.
    const bdText = async (u, ms = 30000) => {
      unlockerCalls += 1; addExtra(usageScope.getStore(), BD_REQUEST_PRICE);
      try {
        const r = await fetch("https://api.brightdata.com/request", { method: "POST", signal: AbortSignal.timeout(ms), headers: { Authorization: `Bearer ${process.env.BRIGHTDATA_API_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify({ zone: process.env.BRIGHTDATA_ZONE || "web_unlocker1", format: "raw", url: u, country: "us", data_format: "markdown" }) });
        return r.ok ? (await r.text()).slice(0, 60000) : "";
      } catch { return ""; }
    };
    const bdHtml = async (u, ms = 40000) => {
      unlockerCalls += 1; addExtra(usageScope.getStore(), BD_REQUEST_PRICE);
      try {
        const r = await fetch("https://api.brightdata.com/request", { method: "POST", signal: AbortSignal.timeout(ms), headers: { Authorization: `Bearer ${process.env.BRIGHTDATA_API_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify({ zone: process.env.BRIGHTDATA_ZONE || "web_unlocker1", format: "raw", url: u, country: "us" }) });
        return r.ok ? htmlToText((await r.text()).slice(0, 3_000_000)).slice(0, 14000) : "";
      } catch { return ""; }
    };
    // Bright Data's store feeds need the Web Scraper product switched on for the account (BRIGHTDATA_FEEDS=on).
    // Bright Data's store feeds answer in minutes, too slow for a scan; the page fetch is used instead (BRIGHTDATA_FEEDS=on to try them).
    const feedsOn = process.env.BRIGHTDATA_FEEDS === "on";
    const FEEDS = { "totalwine.com": "gd_mpmimloj4233pwoez", "target.com": "gd_ltppk5mx2lp0v1k0vo" };
    const slowOk = Boolean(usageScope.getStore()?.storeTest);
    const bdFeed = async (u, id, ms = 45000) => {
      unlockerCalls += 1; addExtra(usageScope.getStore(), BD_REQUEST_PRICE);
      try {
        const r = await fetch(`https://api.brightdata.com/datasets/v3/scrape?dataset_id=${id}&format=json`, { method: "POST", signal: AbortSignal.timeout(ms), headers: { Authorization: `Bearer ${process.env.BRIGHTDATA_API_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify({ input: [{ url: u }] }) });
        const tx = await r.text();
        diag.push({ name: "grocer-feed", outcome: `${hostOf(u)} HTTP ${r.status} ${tx.length}b: ${tx.slice(0, slowOk ? 2500 : 500).replace(/\s+/g, " ")}` });
        if (r.status === 200) return tx.slice(0, 60000);
        // Still running on Bright Data's side: wait for the snapshot (only when there is time to).
        let sid = ""; try { sid = JSON.parse(tx).snapshot_id || ""; } catch {}
        if (r.status !== 202 || !sid || !slowOk) return "";
        const tP = Date.now();
        while (Date.now() - tP < 150000) {
          await new Promise((res) => setTimeout(res, 8000));
          const g = await fetch(`https://api.brightdata.com/datasets/v3/snapshot/${sid}?format=json`, { signal: AbortSignal.timeout(20000), headers: { Authorization: `Bearer ${process.env.BRIGHTDATA_API_KEY}` } }).catch(() => null);
          if (!g) continue;
          const body = await g.text();
          if (g.status === 200) { diag.push({ name: "grocer-feed", outcome: `${hostOf(u)} snapshot ready after ${Math.round((Date.now() - tP) / 1000)}s ${body.length}b: ${body.slice(0, 3000).replace(/\s+/g, " ")}` }); return body.slice(0, 60000); }
          if (g.status !== 202) { diag.push({ name: "grocer-feed", outcome: `${hostOf(u)} snapshot HTTP ${g.status}: ${body.slice(0, 200)}` }); return ""; }
        }
        diag.push({ name: "grocer-feed", outcome: `${hostOf(u)} snapshot not ready after 150s` });
        return "";
      } catch (e) { diag.push({ name: "grocer-feed", outcome: `${hostOf(u)} ${e.name}` }); return ""; }
    };
    const readStore = (u0) => {
      // Walmart review and search addresses point back to the product page.
      let u = u0.replace(/[?#].*$/, "");
      const wm = u.match(/walmart\.com\/reviews\/product\/(\d+)/);
      if (wm) u = `https://www.walmart.com/ip/${wm[1]}`;
      const h = hostOf(u);
      // Whole Foods loads directly. Walmart keeps its ingredient panel inside the page data, so it is
      // read as the full page (US visitor). The product feeds are used only when the account has them on.
      if (/wholefoodsmarket\.com$/.test(h)) return pageText(u, 15000).catch(() => "").then((text) => ({ u, text }));
      if (/walmart\.com$/.test(h)) return bdHtml(u).then((text) => ({ u, text }));
      const feed = feedsOn ? Object.entries(FEEDS).find(([fh]) => h.endsWith(fh)) : null;
      return (feed ? bdFeed(u, feed[1]).then((t) => t || bdText(u, 20000)) : bdText(u)).then((text) => ({ u, text }));
    };
    const capAll = (pr, ms, fb) => Promise.race([pr, new Promise((r) => setTimeout(() => r(fb), ms))]);
    const texts = await Promise.all(urls.map((u) => capAll(readStore(u), slowOk ? 215000 : 32000, { u, text: "" })));
    diag.push({ name: "grocer-unlocked", outcome: texts.map((x) => `${x.text.length}c ${/ingredients?\W/i.test(x.text) ? "with ingredients" : "no ingredients"}: ${x.u}`).join(" | ").slice(0, 500) });
    // What the store itself lists under Ingredients, kept even when it is one item
    // (shown as the store's statement; it does not count as a full ingredient list).
    for (const x of texts) if (x.text.length > 300) storePagesRead.push(x.u);
    for (const x of texts) {
      const m = x.text.match(/^Ingredients:\s*([^\n]{2,200})/im);
      if (m && !storeListed && m[1].trim().length <= 70 && m[1].trim().split(/\s+/).length <= 9 && !/see (label|package)|not available|n\/a|featuring|vineyard|notes? of|flavou?rs? of|aromas?/i.test(m[1])) storeListed = { text: m[1].trim().replace(/\s+/g, " ").slice(0, 200), url: x.u, host: hostOf(x.u) };
    }
    for (const x of texts) { const m = x.text.match(/[^\n]{0,80}ingredients?[^\n]{0,200}(\n[^\n]{0,200}){0,3}/i); if (m) diag.push({ name: "grocer-snippet", outcome: `${hostOf(x.u)}: ${m[0].replace(/\s+/g, " ").slice(0, 500)}` }); }
    for (const x of texts.filter((t) => /ingredient/i.test(t.text)).sort((p, q) => Number(/ingredients?\s*:/i.test(q.text)) - Number(/ingredients?\s*:/i.test(p.text)))) {
      const read = await runAgent({ diag,
        name: "ingredients-grocer-read", model: lookupModel(), system: INGREDIENTS_SYSTEM, schema: INGREDIENTS_SCHEMA, send, deadline: Date.now() + 15000,
        content: ask(`Wine: ${wineLine(wine)}. Read the ingredient list from this product page (${x.u}). Source "retailer", source_url that page. If the page is for a different wine, found false.\n\n${x.text.slice(0, 9000)}`),
        tools: [],
      }).catch(() => null);
      if (read?.found && (read.ingredients || []).length >= 2) return { ...read, source: "retailer", source_url: x.u };
    }
    return null;
  };
  // The store lookup starts right away, alongside the rest (waiting for the brand's
  // own answer first added half a minute); its result is used only when the brand has no list.
  const grocersEarly = packetOn ? Promise.race([runGrocersCode().catch(() => null), new Promise((r) => setTimeout(() => r(null), usageScope.getStore()?.storeTest ? 225000 : 45000))]) : null;
  const grocerIngredientsLookup = viaPacket(
    () => ingredientsLookup.then((own) => (cleanIngredients(own, wine).ingredients.length ? null : grocersEarly)).catch(() => null),
    () => ingredientsLookup.then((own) => (cleanIngredients(own, wine).ingredients.length ? null : runGrocers())).catch(() => null));

  // Anything scannable or traceable on the bottle: QR codes (from the shopper's
  // photo or label photos found online), the barcode number and the
  // "bottled by" line. Each is followed to look for the ingredient list.
  const codesIngredientsLookup = (async () => {
    const ol = await onlineLabelLookup;
    diag.push({ name: "t", outcome: "after onlineLabel", ms: Date.now() - tLook });
    const lcs = [id.label_claims || {}, ol?.claims || {}];
    const bottler = lcs.map((x) => String(x.bottled_by || "").trim()).find(Boolean) || "";
    const barcode = [id.ean, ...lcs.map((x) => x.barcode)].map((x) => String(x || "").replace(/\D/g, "")).find((x) => x.length >= 8 && x.length <= 14) || "";
    const qrs = [...new Set([qrUrl, ...(ol?.qrUrls || [])].filter((q) => /^https?:\/\//i.test(q || "")))].slice(0, 2);
    diag.push({ name: "codes", outcome: `qr ${qrs.length}, barcode ${barcode || "none"}, bottled by ${bottler || "none"}`.slice(0, 200) });
    // QR pages first: they are the bottle's own information.
    for (const q of qrs) {
      const text = await pageText(q, 9000);
      if (!/ingredi|zutaten|ingr[eé]dients|ingredientes/i.test(text)) continue;
      const read = await runAgent({ diag,
        name: "ingredients-qr", model: lookupModel(), system: INGREDIENTS_SYSTEM, schema: INGREDIENTS_SCHEMA, send, deadline: Math.max(deadline, Date.now() + 10000),
        content: ask(`Wine: ${wineLine(wine)}. This page is behind the QR code on the bottle (${q}). Read its ingredient list. Source "elabel", source_url ${q}. If it is a different wine, found false.\n\n${text.slice(0, 9000)}`),
        tools: [],
      }).catch(() => null);
      if (read?.found && (read.ingredients || []).length) return { ...read, source: "elabel", source_url: q };
    }
    if (!bottler && !barcode) return null;
    const queries = [barcode ? `${barcode} wine ingredients` : "", bottler ? `${bottler} ${wine.name} ingredients` : ""].filter(Boolean);
    return runAgent({ diag,
      name: "ingredients-bottler", model: lookupModel(), system: INGREDIENTS_SYSTEM + `
This run follows what is printed on the bottle: the barcode number and the company that made or bottled it${bottler ? ` ("${bottler}")` : ""}. Find that company's page or a listing for this exact wine (barcode matches) with its ingredient list.`,
      schema: INGREDIENTS_SCHEMA, send, deadline: Math.max(deadline, Date.now() + 12000),
      content: ask(`Wine: ${wineLine(wine)}. Search exactly:\n${queries.map((x, i) => `${i + 1}. ${x}`).join("\n")}`),
      tools: webTools(queries.length, 2),
    }).catch(() => null);
  })().catch(() => null);

  // EU ingredient and nutrition declaration: the e-label from the QR code,
  // plus the e-label, winery and European sellers found by search.
  const euLookup = (async () => {
    const applicability = euApplicability(wine);
    const status = { applicable: applicability.applicable, note: applicability.note, steps: [], complete: true, rounds: 0, qr: null, checked: [] };
    if (!applicability.applicable && !qrUrl) return { status, facts: null };
    const ean = /^\d{8,14}$/.test(String(id.ean || "").replace(/\s/g, "")) ? String(id.ean).replace(/\s/g, "") : "";
    const rank = { elabel: 0, winery: 1, consortium: 1, distributor: 2, retailer: 3, other: 4 };
    const SUGAR_WORDS = /zuccher|sucres?\b|zucker|azúcar|açúcar|sugars?\b|kcal|\bkj\b|valori nutrizionali|valeurs nutritionnelles|nährwert|nutrition|ingredi|zutaten/i;
    const seenUrls = new Set();
    const readOne = async (p) => {
      if (/\.pdf(\?|$)/i.test(p.url)) {
        const got = await fetchPdf(p.url, 7000);
        return { p, t: got.data ? await pdfText(got.data) : "" };
      }
      return { p, t: await pageText(p.url, 7000) };
    };

    // The QR code on the bottle: read it first and say what kind it is.
    const qrPages = [];
    if (qrUrl) {
      const got = await readOne({ url: qrUrl, kind: "elabel" });
      status.qr = { url: qrUrl, type: qrType(got.t) };
      diag.push({ name: "qr", outcome: `${status.qr.type}: ${qrUrl}`.slice(0, 200) });
      seenUrls.add(qrUrl);
      if (status.qr.type === "nutrition") qrPages.push(got);
    }

    // One search round: run the plans in parallel, read the pages found, and
    // let the reader pick this wine's declaration.
    const round = async (plans, carried) => {
      status.rounds += 1;
      // New research flow: the European searches run in code (no search agents); the pages found are read as before.
      const euSearchCode = async (p) => {
        const t0e = Date.now();
        const lists = await Promise.all(p.queries.map((q) => serpSearch(q)));
        const words = norm(wine.name).split(" ").filter((w) => w.length > 2 && !KEY_NOISE.has(w));
        const pt = producerTokens(wine);
        const pages = [], snippet_sugar = [];
        const SUG = /(zuccher\w*|sucres?|zucker|az[uú]car\w*|a[cç][uú]car\w*|sugars?)[^0-9<\n]{0,30}((?:<|less than|meno di|moins de|unter)?\s*\d+[.,]?\d*\s*g(?:\s*\/\s*(?:100\s*ml|l))?)/i;
        for (const r of lists.flat().slice(0, 24)) {
          const hay = norm(`${r.title} ${r.snippet} ${r.display}`);
          if ((words.length && !words.some((w) => hay.includes(w))) || (pt.length && !pt.some((w) => hay.includes(w)))) continue;
          const u = await resolveResultUrl(r.url);
          if (!/^https?:\/\//.test(u) || pages.some((x) => x.url === u)) continue;
          const h = hostOf(u);
          if (SKIP_RESULT_HOSTS.test(h)) continue;
          const kind = /e-?label|scantrust|u-label|bottlebooks|vinid|qr\.|digital-?label|wine-?label/i.test(h) ? "elabel" : classifyResult({ ...r, url: u }, wine, hostOf(site || "")).kind === "winery" ? "winery" : "retailer";
          pages.push({ url: u, kind });
          const m = `${r.title} ${r.snippet}`.match(SUG);
          if (m) snippet_sugar.push({ url: u, kind, sugars_original: `${m[1]} ${m[2]}`.replace(/\s+/g, " ").trim(), vintage: (`${r.title} ${r.snippet}`.match(/\b(20[12]\d)\b/) || [])[1] || "" });
        }
        diag.push({ name: p.name, ms: Date.now() - t0e, outcome: `code search: ${pages.length} pages, ${snippet_sugar.length} sugar snippets` });
        return { pages: pages.slice(0, 6), snippet_sugar: snippet_sugar.slice(0, 4) };
      };
      const results = await Promise.all(plans.map((p) => (packetOn ? euSearchCode(p).catch(() => null) : runAgent({ diag,
        name: p.name, model: lookupModel(), system: euSearchSystem(wine, p.queries), schema: EU_SEARCH_SCHEMA, send, deadline: deadline - 5000,
        content: ask("Run the searches and return the pages."),
        tools: [{ type: "web_search_20250305", name: "web_search", max_uses: p.queries.length }],
      }).catch(() => null))));
      results.forEach((r, i) => { status.steps.push(plans[i].name); if (!r) status.complete = false; });
      const pages = [];
      for (const p of results.flatMap((r) => r?.pages || []).sort((a, b) => (rank[a.kind] ?? 9) - (rank[b.kind] ?? 9))) {
        if (/^https?:\/\//.test(p.url) && !seenUrls.has(p.url)) { seenUrls.add(p.url); pages.push(p); }
      }
      const kept = pages.filter((p) => ["elabel", "winery", "consortium", "distributor"].includes(p.kind) || /\.pdf(\?|$)/i.test(p.url) || !wrongShopPage(p.url, wine));
      if (kept.length < pages.length) diag.push({ name: "eu-pages-skipped", outcome: pages.filter((p) => !kept.includes(p)).map((p) => p.url).join(" , ").slice(0, 300) });
      const fetched = await Promise.all(kept.slice(0, 6).map(readOne));
      for (const x of fetched) { try { status.checked.push(new URL(x.p.url).hostname.replace(/^www\./, "")); } catch {} }
      const useful = [...carried, ...fetched.filter((x) => x.t && SUGAR_WORDS.test(x.t))].slice(0, 3);
      diag.push({ name: `eu-pages r${status.rounds}`, outcome: `${useful.length}/${kept.length} useful (${fetched.map((x) => `${x.t.length}c`).join(" ")}): ${useful.map((x) => x.p.url).join(" , ")}`.slice(0, 400) });
      const snippets = results.flatMap((r) => r?.snippet_sugar || []).filter((x) => /^https?:\/\//.test(x.url) && x.sugars_original);
      if (snippets.length) diag.push({ name: "eu-snippets", outcome: snippets.map((x) => `${x.sugars_original} @ ${x.url}`).join(" | ").slice(0, 300) });
      const unread = kept.slice(0, 6).filter((p) => !useful.some((x) => x.p.url === p.url)).slice(0, 3);
      if (!useful.length && !unread.length && !snippets.length) return null;
      const snippetText = snippets.length
        ? `\n\nSugar figures seen in search results (use only if no page confirms better; the page url is the source):\n${snippets.map((x) => `- ${x.sugars_original} (vintage ${x.vintage || "not shown"}, ${x.kind}) at ${x.url}`).join("\n")}`
        : "";
      const facts = await runAgent({ diag,
        name: `eu-read r${status.rounds}`, model: lookupModel(), system: EU_READ_SYSTEM, schema: EU_FACTS_SCHEMA, send, deadline: Math.max(deadline, Date.now() + (unread.length ? 12000 : 8000)),
        content: ask(`Wine: ${wineLine(wine)}${id.bottle_size ? `, ${id.bottle_size}` : ""}.\n\n${useful.map((x) => `Page (${x.p.kind}) ${x.p.url}:\n${x.t.slice(0, 5000)}`).join("\n\n")}${unread.length ? `\n\nThese pages could not be read directly; fetch them with web_fetch if the pages above don't settle it:\n${unread.map((p) => `- (${p.kind}) ${p.url}`).join("\n")}` : ""}${snippetText}`),
        tools: unread.length ? [{ type: "web_fetch_20250910", name: "web_fetch", max_uses: unread.length }] : [],
      });
      if (!facts) status.complete = false;
      if (!facts?.found) return null;
      const all = [...useful.map((x) => x.p), ...kept, ...snippets];
      const src = all.find((p) => p.url === facts.source_url) || useful[0]?.p;
      facts.kind = facts.is_official_elabel ? "elabel" : src?.kind || "retailer";
      if (!facts.source_url) facts.source_url = src?.url || "";
      return facts;
    };

    let facts = await round(euSearchPlans(wine, ean, 1), qrPages);
    // Step 6: nothing found, widen the search before giving up.
    if (!facts && deadline - Date.now() > 12000) facts = await round(euSearchPlans(wine, ean, 2), []);
    else if (!facts) status.complete = false;
    status.checked = [...new Set(status.checked)];
    return { status, facts };
  })().catch(() => ({ status: { applicable: true, note: "", steps: [], complete: false, checked: [] }, facts: null }));

  // No typical tasting notes: only the winery's or importer's own.

  const tastingLookup = viaPacket(() => null, () => (async () => {
    const first = await runAgent({ diag,
      name: "tasting", model: lookupModel(), system: tastingPrompt(wine, site, page), schema: TASTING_SCHEMA, send, deadline,
      content: ask("Find the winery's tasting notes and food pairings for this wine."), tools: webTools(1, 2),
    }).catch(() => null);
    if (cleanTasting(first) || Date.now() > deadline - 6000) return first;
    return runAgent({ diag,
      name: "tasting-importer", model: lookupModel(), system: tastingPrompt(wine, "", ""), schema: TASTING_SCHEMA, send, deadline: deadline + 4000,
      content: ask(`The winery's own site gave nothing. Search "${[wine.producer, wine.name].filter(Boolean).join(" ")} importer tasting notes food pairing" and use the official importer's or distributor's page for this exact wine.`),
      tools: webTools(2, 2),
    }).catch(() => null);
  })());

  const ratingsLookup = viaPacket(() => null, () => runAgent({ diag,
    name: "ratings", model: lookupModel(), system: ratingsPrompt(wine), schema: RATINGS_SCHEMA, send, deadline,
    content: ask("Find this wine's professional critic ratings."), tools: webTools(1, 1),
  }).catch(() => null));

  let [tech, farm, vegan, cert, barnivore] = await Promise.all([
    techLookup(),
    // Farming and certifications: when the pages read say nothing either way about sustainable or
    // organic farming, one small search agent looks (certifier lists, the winery's FAQ), as the old flow did.
    viaPacket((e) => ((e.out.claims || []).some((c) => (c.claim === "sustainable" || c.claim === "organic") && /^https?:\/\//.test(c.url || "") && (c.this_wine || ["brand", "winery", "certifier"].includes(c.source_kind))) ? null : runAgent({ diag,
      name: "farm", model: lookupModel(), system: farmPrompt(wine, site), schema: agentSchema(FARM_IDS, false), send, deadline: Date.now() + 32000,
      content: ask("Check farming and certifications and fill the items."), tools: webTools(2, 2),
    }).catch(() => null)), () => runAgent({ diag,
      name: "farm", model: lookupModel(), system: farmPrompt(wine, site), schema: agentSchema(FARM_IDS, false), send, deadline,
      content: ask("Check farming and certifications and fill the items."), tools: webTools(1, 2),
    })),
    viaPacket(() => null, () => runAgent({ diag,
      name: "vegan", model: lookupModel(), system: veganPrompt(wine, site), schema: agentSchema(VEGAN_IDS, false), send, deadline,
      content: ask("Check vegan status and fill the items."), tools: webTools(1, 1),
    })),
    certScan(site, wine.country, diag),
    barnivoreLookup(),
  ]);
  diag.push({ name: "t", outcome: "after tech+barnivore", ms: Date.now() - tLook });
  // Rescue path found the winery's domain: run the certification check there.
  if (!cert && !site && producerOrigin) cert = await certScan(producerOrigin, wine.country, diag);

  // A sheet whose sugar is impossible for the wine's style is the wrong wine
  // (e.g. a Brut sheet at 10 g/L for a Brut Nature, which is 3 g/L at most).
  if (tech?.nutrition?.residual_sugar_g_l != null) {
    const styleText = norm(`${wine.name} ${wine.style}`);
    const maxSugar = /\b(nature|pas dose|dosaggio zero|zero dosage|non dose|brut zero)\b/.test(styleText) ? 3
      : /\bextra brut\b/.test(styleText) ? 6 : null;
    if (maxSugar != null && tech.nutrition.residual_sugar_g_l > maxSugar + 0.5) {
      diag.push({ name: "sheet-rejected", outcome: `sugar ${tech.nutrition.residual_sugar_g_l} g/L impossible for this style (max ${maxSugar}): ${tech.tech_sheet_url}` });
      tech = null;
    }
  }

  // Tech sheet sanity: a sheet with analysis numbers is a lab sheet, and a
  // sheet for another vintage is marked as such on every item it supports.
  if (tech) {
    const n = tech.nutrition || {};
    const hasNumbers = [n.residual_sugar_g_l, n.total_so2_mg_l, n.ph, n.ta_g_l].some((v) => v != null);
    const ts = (tech.checks || []).find((c) => c.id === "tech_sheet");
    if (hasNumbers && ts && ts.status !== "pass") Object.assign(ts, { status: "pass", evidence: "lab", detail: "Tech sheet with lab analysis numbers." });
    const sheetYear = String(tech.tech_sheet_vintage || "").match(/(19|20)\d{2}/)?.[0];
    const wineYear = String(wine.vintage || "").match(/(19|20)\d{2}/)?.[0];
    if (sheetYear && wineYear && sheetYear !== wineYear) {
      for (const c of tech.checks || []) {
        if (c.status !== "unknown" && c.status !== "na" && c.scope === "this_wine") {
          c.scope = "related_wine";
          c.detail = `${sheetYear} sheet: ${c.detail}`;
        }
      }
    }
  }

  // 4. Merge.
  const best = {};
  for (const part of [tech, farm, vegan]) for (const c of part?.checks || []) best[c.id] = better(best[c.id], c);
  for (const src of markSources) {
    const marks = findMarks(src.text);
    const found = marksToChecks(marks, src);
    if (found.length || marks.codes.length) diag.push({ name: `marks ${src.label}`, outcome: `${found.map((c) => `${c.id}/${c.evidence}`).join(", ") || "none"}${marks.codes.length ? ` codes ${marks.codes.join(",")}` : ""}` });
    for (const c of found) best[c.id] = better(best[c.id], c);
  }
  // Hand harvesting (manual harvest is the same) stated on any page or sheet
  // from the winery: its product page, spec page or tech sheet.
  {
    const nameWords = norm(wine.name).split(" ").filter((w) => w.length > 2);
    const needStyle = STYLE_WORDS.filter((w) => REQUIRED_STYLE.has(w) && nameWords.includes(w));
    const pageFits = (text) => {
      const words = new Set(norm(text).split(" "));
      const hits = nameWords.filter((w) => words.has(w)).length;
      return hits >= Math.ceil(nameWords.length * 0.6) && needStyle.every((w) => words.has(w));
    };
    const pps = await productPages;
    diag.push({ name: "t", outcome: "after productPages", ms: Date.now() - tLook });
    diag.push({ name: "product-page", outcome: pps.map((x) => `${x.url}: ${x.text.length}c fits ${pageFits(x.text)} harvest ${HAND_HARVEST_RE.test(x.text)}`).join(" | ").slice(0, 360) || "none found" });
    const pools = [
      ...markSources.filter((m) => m.label !== "Label").map((m) => ({ text: m.text, url: m.url, where: m.label === "Tech sheet" ? "tech sheet" : "winery page" })),
      ...pps.filter((x) => pageFits(x.text)).map((x) => ({ text: x.text, url: x.url, where: "winery product page" })),
    ];
    for (const pool of pools) {
      const m = String(pool.text || "").match(HAND_HARVEST_RE);
      if (m && !(best.hand_harvested && (best.hand_harvested.status === "pass" || best.hand_harvested.status === "fail") && best.hand_harvested.evidence !== "estimate")) {
        const ctx = (String(pool.text).match(new RegExp(`.{0,40}${m[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.{0,40}`, "i")) || [m[0]])[0].replace(/\s+/g, " ").trim();
        best.hand_harvested = { id: "hand_harvested", status: "pass", evidence: "winery", scope: "this_wine", as_of: "", detail: `Winery ${pool.where}: "${ctx}" (manual harvest is hand harvesting).`, source_url: pool.url || "", origin: `Winery ${pool.where}` };
        diag.push({ name: "hand-harvest", outcome: `${pool.where}: ${m[0]}` });
        break;
      }
    }
  }
  for (const st of WINERY_STATEMENTS) {
    if (!st.producer.test(`${wine.producer} ${wine.name}`)) continue;
    const cur = best[st.id];
    if (cur && (cur.status === "pass" || cur.status === "fail") && cur.evidence !== "estimate") continue;
    best[st.id] = { id: st.id, status: "pass", evidence: "winery", scope: st.scope, as_of: "", detail: `Winery website (lecontesse.it): "${st.quote}" (manual harvest is hand harvesting).`, source_url: st.url, origin: "Winery website: lecontesse.it" };
    diag.push({ name: "winery-statement", outcome: `${st.id}: ${st.url}` });
  }
  if (barnivore) {
    const detail = barnivore.quote
      ? `Barnivore, winery's reply: "${barnivore.quote.length > 220 ? barnivore.quote.slice(0, 217).replace(/\s+\S*$/, "") + "..." : barnivore.quote}"`
      : `Barnivore lists the producer as ${barnivore.status === "pass" ? "vegan" : "not vegan"}.`;
    best.vegan = { id: "vegan", status: barnivore.status, evidence: "winery", scope: "producer", as_of: barnivore.as_of, detail, source_url: barnivore.url };
    // Replies that depend on the wine's color ("Only our red wines are
    // vegan") are judged against this wine's color.
    const orgNow = (best.organic?.status === "pass" && ["winery", "certified", "lab"].includes(best.organic.evidence) && best.organic.scope === "this_wine")
      || LABEL_ORGANIC_RE.test(String(id.label_claims?.printed_text || "")) || (id.label_claims?.claims || []).includes("organic");
    const byOrganic = veganByOrganic(barnivore.quote || "", orgNow);
    if (byOrganic) {
      best.vegan = { ...best.vegan, status: "pass", scope: "this_wine", detail: `${detail} This wine is made with organic grapes, so it is vegan by the winery's answer.` };
      diag.push({ name: "vegan-by-organic", outcome: "made with organic grapes: pass" });
    }
    const byColor = byOrganic ? null : veganByColor(barnivore.quote || "", wine);
    if (byColor) {
      best.vegan = { ...best.vegan, status: byColor.status, scope: "this_wine", detail: `${detail} This is a ${byColor.color} wine, so it ${byColor.status === "pass" ? "is vegan" : "is not vegan"} by the winery's answer.` };
      diag.push({ name: "vegan-by-color", outcome: `${byColor.color}: ${byColor.status}` });
    }
  }
  if (cert) {
    const detail = cert.snippet ? `Winery site: "...${cert.snippet.split(" ").slice(0, 20).join(" ")}..."` : `The winery's site names ${cert.term} certification.`;
    for (const id of ["sustainable", "certifications"]) {
      // A mention on the winery's own site is the winery's statement, not
      // proof of a certificate, so it counts as "winery", not "certified".
      const mine = { id, status: "pass", evidence: "winery", scope: "producer", as_of: "", detail, source_url: cert.url };
      // The winery's own site beats any non certified finding from elsewhere.
      if (!(best[id]?.status === "pass" && best[id]?.evidence === "certified")) best[id] = mine;
    }
  }
  // Sugar per glass is computed here, not left to the model's wording.
  // EU declaration: a legally required label, so it beats estimates and
  // typical values, and its ingredient list scores the additive items.
  const euRes = await euLookup;
  diag.push({ name: "t", outcome: "after eu", ms: Date.now() - tLook });
  const eu = euRes?.facts || null;
  const euStatus = euRes?.status || { applicable: false, note: "", steps: [], complete: true };
  const euDisclosure = {
    applicable: euStatus.applicable,
    note: euStatus.note,
    status: euStatus.applicable ? (euStatus.complete ? "completed" : "additional_verification") : "not_applicable",
    checked: euStatus.checked || [],
    qr: euStatus.qr || null,
    sugar: null,
    calories: null,
    carbs: null,
    abv: null,
    ingredients: [],
    allergens: [],
    additives: [],
    source: null,
    message: "",
  };
  if (eu) {
    if (!tech) tech = { checks: [], sources: [], nutrition: { ...EMPTY_NUTRITION }, tech_sheet_url: "", tech_sheet_vintage: "" };
    tech.nutrition = tech.nutrition || { ...EMPTY_NUTRITION };
    const n = tech.nutrition;
    // Source types: the e-label itself, the winery or its European distributor
    // (winery evidence); a European online shop repeating the label (third
    // party, accepted only for the exact vintage); anything else is an estimate.
    const euYear0 = String(eu.vintage || "").match(/(19|20)\d{2}/)?.[0] || "";
    const wineYear0 = String(wine.vintage || "").match(/(19|20)\d{2}/)?.[0] || "";
    // A shop's copy only counts as verified when both the bottle and the page
    // name the same vintage; non vintage shop listings stay estimates.
    const evidence = ["elabel", "winery", "consortium", "distributor"].includes(eu.kind) ? "winery"
      : eu.kind === "retailer" && wineYear0 && euYear0 === wineYear0 ? "third_party" : "estimate";
    const sourceType = eu.kind === "elabel" ? "Verified European E-Label" : eu.kind === "winery" ? "Winery" : eu.kind === "consortium" ? "Official consortium" : eu.kind === "distributor" ? "European distributor" : "Third party (European shop)";
    let host = "";
    try { host = new URL(eu.source_url).hostname.replace(/^www\./, ""); } catch {}
    const euYear = String(eu.vintage || "").match(/(19|20)\d{2}/)?.[0] || "";
    const wineYear = String(wine.vintage || "").match(/(19|20)\d{2}/)?.[0] || "";
    const otherVintage = Boolean(euYear && wineYear && euYear !== wineYear);
    const vintageVerified = wineYear ? euYear === wineYear : !euYear;
    euDisclosure.source = {
      type: eu.kind === "elabel" && !vintageVerified ? "European e-label (vintage not confirmed)" : sourceType,
      verified_elabel: eu.kind === "elabel" && vintageVerified,
      host, url: eu.source_url, vintage: eu.vintage || "", vintage_verified: vintageVerified, bottle_size: eu.bottle_size || "",
    };
    // How to name the source in details: an e-label, a shop's copy of the EU
    // nutrition panel, or a winery / consortium document.
    const docName = eu.kind === "elabel" ? "official EU e-label"
      : eu.kind === "retailer" ? `EU nutrition panel shown by ${host}`
      : eu.kind === "consortium" ? `consortium tech sheet (${host})`
      : eu.kind === "distributor" ? `European distributor page (${host})`
      : `winery page (${host})`;
    const label = otherVintage ? `${docName}, ${euYear} vintage` : docName;
    const via = "";
    const weak = (src) => !src || src === "none" || src === "estimate" || src === "typical";
    const strong = (c) => c && (c.evidence === "lab" || c.evidence === "certified");
    const euBase = { scope: otherVintage ? "related_wine" : "this_wine", as_of: eu.vintage || "", source_url: eu.source_url || "" };
    const filled = [];
    if (eu.abv != null && n.abv == null) n.abv = eu.abv;
    // Verified sugar: winery-level sources for this wine, or a European shop
    // copy for the exact vintage. Never an estimate, never another vintage.
    // A winery, importer or e-label figure for another vintage of the same wine counts (sugar barely changes year to year) and says so; shops still need the exact year.
    // A shop page alone never passes or fails a wine on sugar: shops disagree with each other.
    const sugarUsable = eu.sugars_100ml != null && evidence === "winery";
    if (sugarUsable && (n.residual_sugar_g_l == null || weak(n.source)) && !strong(best.sugar_under_1g)) {
      const bound = /</.test(eu.sugars_original || "");
      // "<0.5 g" is an upper bound: 0.5 g / 100 ml = about 0.74 g per 5 oz.
      const per5 = (bound ? Math.max(eu.sugars_100ml, 0.5) : eu.sugars_100ml) * 1.4787;
      const kindLabel = eu.sugars_kind === "residual_sugar" ? "residual sugar" : "total sugars";
      const original = eu.sugars_original || `${eu.sugars_100ml} g / 100 ml`;
      n.eu_sugar = true;
      n.sugar_kind = eu.sugars_kind;
      if (bound) {
        n.residual_sugar_g_l = null;
        n.sugar_below_g_l = Math.max(eu.sugars_100ml, 0.5) * 10;
      } else {
        n.residual_sugar_g_l = Math.round(eu.sugars_100ml * 1000) / 100;
      }
      n.source = evidence === "third_party" ? "third_party" : "winery";
      best.sugar_under_1g = { ...euBase, id: "sugar_under_1g", status: Math.round(per5 * 10) / 10 <= 1 ? "pass" : "fail", evidence,
        detail: `${bound ? "Under " : ""}${per5.toFixed(2)} g ${kindLabel} per 5 oz: ${original} on the ${label}.`, ...(otherVintage ? { scope: "this_wine" } : {}) };
      euDisclosure.sugar = {
        per_5oz: Math.round(per5 * 100) / 100,
        upper_bound: bound,
        original,
        kind: kindLabel,
        source_type: sourceType,
        host,
        url: eu.source_url,
        vintage: eu.vintage || "",
        vintage_verified: vintageVerified,
      };
      filled.push("sugar");
    } else if (eu.sugars_100ml != null) {
      diag.push({ name: "eu-sugar-not-used", outcome: `${eu.kind}, vintage ${eu.vintage || "not shown"} vs ${wine.vintage || "NV"}: ${eu.sugars_original}` });
    }
    const euEvidenceOk = evidence !== "estimate" && !otherVintage;
    if (eu.energy_kcal_100ml != null && euEvidenceOk && !strong(best.calories) && !(best.calories?.evidence === "winery" && evidence !== "winery")) {
      n.calories_5oz = Math.round(eu.energy_kcal_100ml * 1.4787);
      best.calories = { ...euBase, id: "calories", status: "pass", evidence, detail: `${label[0].toUpperCase() + label.slice(1)}: ${eu.energy_kcal_100ml} kcal per 100 ml, about ${n.calories_5oz} per 5 oz${via}.` };
      euDisclosure.calories = { per_5oz: n.calories_5oz, per_100ml: eu.energy_kcal_100ml, original: eu.energy_original || `${eu.energy_kcal_100ml} kcal / 100 ml` };
      filled.push("calories");
    }
    if (eu.carbs_100ml != null && euEvidenceOk && !strong(best.carbs) && !(best.carbs?.evidence === "winery" && evidence !== "winery")) {
      n.carbs_5oz = Math.round(eu.carbs_100ml * 14.787) / 10;
      best.carbs = { ...euBase, id: "carbs", status: "pass", evidence, detail: `${label[0].toUpperCase() + label.slice(1)}: ${eu.carbs_100ml} g carbs per 100 ml, about ${n.carbs_5oz} g per 5 oz${via}.` };
      euDisclosure.carbs = { per_5oz: n.carbs_5oz, per_100ml: eu.carbs_100ml, original: eu.carbs_original || `${eu.carbs_100ml} g / 100 ml` };
      filled.push("carbs");
    }
    if (eu.abv != null && euEvidenceOk) euDisclosure.abv = eu.abv;
    const list = eu.ingredients || [];
    const listOk = evidence === "winery" ? list.length >= 1 : list.length >= 2 && list.some((x) => /sulph|sulfi|solfit/i.test(x));
    if (listOk && evidence !== "estimate" && !otherVintage) {
      const basicRe = /^(grapes?|uve|raisins?|uva|wine|organic grapes|sulph|sulfi|preservative: (sulph|sulfi)|antioxidant: (sulph|sulfi)|acidity regulator: tartaric|tartaric|packaging gas|nitrogen|argon|carbon dioxide|protective atmosphere|yeast)/i;
      euDisclosure.ingredients = list;
      euDisclosure.allergens = eu.allergens || [];
      euDisclosure.additives = list.filter((x) => !basicRe.test(x.trim()));
    }
    if (listOk && evidence !== "estimate") {
      const styleText = `${wine.name} ${wine.style}`;
      const sparkling = /sparkl|spumante|champagne|cava|cr[eé]mant|prosecco|franciacorta|sekt|brut|frizzante|mousseux|espumoso/i.test(styleText);
      const zeroDosage = /brut nature|pas dos|dosaggio zero|zero dosage|non dos|brut zero|dosage zero/i.test(styleText);
      for (const c of ingredientChecks({ ...eu, ingredients: list, sparkling, zeroDosage }, evidence)) {
        if (otherVintage) c.scope = "related_wine";
        if (via) c.detail = `${c.detail.replace(/\.$/, "")}${via}.`;
        if (c.status === "unknown" && best[c.id] && best[c.id].status !== "unknown") continue;
        if (!strong(best[c.id]) && !(best[c.id]?.evidence === "winery" && evidence !== "winery")) best[c.id] = c;
      }
    } else {
      eu.ingredients = [];
    }
    diag.push({ name: "eu-label", outcome: `${eu.kind}/${evidence}${otherVintage ? `, ${euYear} label` : ""}: ${filled.join(", ") || "no nutrition"}; ${list.length} ingredients${listOk ? "" : " (not used)"} from ${eu.source_url}`.slice(0, 300) });
  }

  // QR code state for the disclosure card.
  if (qrState === "undecoded") euDisclosure.qr = { type: "undecoded", url: "", message: "QR code detected — unable to decode." };
  else if (qrState === "not_a_link") euDisclosure.qr = { type: "marketing", url: "", message: "" };

  // Nutrition printed on the bottle label (read from the photo): the
  // producer's own figure, ahead of e-label copies, shops and calculations.
  const ln = id.label_nutrition || {};
  if (image && (ln.energy_kcal_100ml != null || ln.sugars_100ml != null || ln.carbs_100ml != null)) {
    if (!tech) tech = { checks: [], sources: [], nutrition: { ...EMPTY_NUTRITION }, tech_sheet_url: "", tech_sheet_vintage: "" };
    tech.nutrition = tech.nutrition || { ...EMPTY_NUTRITION };
    const n = tech.nutrition;
    const lb = { scope: "this_wine", as_of: wine.vintage || "", source_url: "", origin: "Bottle label" };
    const printed = ln.printed_text ? ` ("${ln.printed_text.slice(0, 60)}")` : "";
    const used = [];
    if (ln.energy_kcal_100ml != null && best.calories?.evidence !== "lab") {
      n.calories_5oz = Math.round(ln.energy_kcal_100ml * 1.4787);
      best.calories = { ...lb, id: "calories", status: "pass", evidence: "winery", detail: `Bottle label: ${ln.energy_kcal_100ml} kcal per 100 ml${printed}, about ${n.calories_5oz} per 5 oz.` };
      euDisclosure.calories = { per_5oz: n.calories_5oz, per_100ml: ln.energy_kcal_100ml, original: ln.energy_original || `${ln.energy_kcal_100ml} kcal`, origin: "Bottle label" };
      used.push("calories");
    }
    if (ln.carbs_100ml != null && best.carbs?.evidence !== "lab") {
      n.carbs_5oz = Math.round(ln.carbs_100ml * 14.787) / 10;
      best.carbs = { ...lb, id: "carbs", status: "pass", evidence: "winery", detail: `Bottle label: ${ln.carbs_100ml} g carbohydrates per 100 ml, about ${n.carbs_5oz} g per 5 oz.` };
      used.push("carbs");
    }
    if (ln.sugars_100ml != null && !(best.sugar_under_1g?.evidence === "lab")) {
      const per5 = ln.sugars_100ml * 1.4787;
      n.residual_sugar_g_l = Math.round(ln.sugars_100ml * 100) / 10;
      n.eu_sugar = true;
      n.sugar_kind = "total_sugars";
      n.source = "winery";
      best.sugar_under_1g = { ...lb, id: "sugar_under_1g", status: Math.round(per5 * 10) / 10 <= 1 ? "pass" : "fail", evidence: "winery", detail: `${per5.toFixed(2)} g total sugars per 5 oz: ${ln.sugars_100ml} g per 100 ml on the bottle label.` };
      euDisclosure.sugar = { per_5oz: Math.round(per5 * 100) / 100, upper_bound: false, original: `${ln.sugars_100ml} g / 100 ml`, kind: "total sugars", source_type: "Bottle label", host: "", url: "", vintage: wine.vintage || "", vintage_verified: true };
      used.push("sugar");
    }
    diag.push({ name: "label-nutrition", outcome: `${used.join(", ") || "none"}: ${ln.printed_text || ""}`.slice(0, 200) });
  }

  if (euDisclosure.applicable && !euDisclosure.sugar) {
    euDisclosure.message = "European nutritional information not located online. This does not mean the winery has failed to provide the required information. The nutritional e-label may only be accessible through the QR code printed on the European bottle.";
  }

  // Fill gaps from the nutrition search, only when the figures come from the
  // winery or its importer.
  const ns = await nutritionSearch;
  diag.push({ name: "t", outcome: "after nutrition", ms: Date.now() - tLook });
  if (ns && (ns.source_kind === "winery" || ns.source_kind === "importer") && ns.source_url) {
    if (!tech) tech = { checks: [], sources: [], nutrition: { ...EMPTY_NUTRITION }, tech_sheet_url: "", tech_sheet_vintage: "" };
    tech.nutrition = tech.nutrition || { ...EMPTY_NUTRITION };
    const n = tech.nutrition;
    const filled = [];
    if (n.calories_5oz == null && ns.calories_5oz != null) { n.calories_5oz = ns.calories_5oz; filled.push("calories"); }
    if (n.carbs_5oz == null && ns.carbs_5oz != null) { n.carbs_5oz = ns.carbs_5oz; filled.push("carbs"); }
    if (n.abv == null && ns.abv != null) n.abv = ns.abv;
    if (n.residual_sugar_g_l == null) {
      const rsl = ns.residual_sugar_g_l ?? (ns.sugar_g_5oz != null ? Math.round((ns.sugar_g_5oz / 0.14787) * 10) / 10 : null);
      if (rsl != null) { n.residual_sugar_g_l = rsl; if (n.source === "none") n.source = "winery"; filled.push("sugar"); }
    }
    const via = ns.source_kind === "importer" ? " (importer)" : "";
    const add = (id, detail) => {
      const c = { id, status: "pass", evidence: "winery", scope: "this_wine", as_of: "", detail, source_url: ns.source_url };
      best[id] = better(best[id], c);
    };
    if (filled.includes("calories")) add("calories", `${ns.calories_5oz} calories per 5 oz, stated by the ${ns.source_kind}${via ? "" : ""}.`);
    if (filled.includes("carbs")) add("carbs", `${ns.carbs_5oz} g carbs per 5 oz, stated by the ${ns.source_kind}.`);
    diag.push({ name: "nutrition-facts", outcome: `${ns.source_kind}: ${filled.join(", ") || "nothing new"} from ${ns.source_url}`.slice(0, 300) });
  } else if (ns && (ns.calories_5oz != null || ns.carbs_5oz != null || ns.sugar_g_5oz != null || ns.residual_sugar_g_l != null || ns.abv != null)) {
    // Figures from any other page in the "nutrition facts" results are shown,
    // labeled as estimates. Values outside sane ranges for wine are dropped.
    const sane = (v, lo, hi) => (v != null && v >= lo && v <= hi ? v : null);
    ns.calories_5oz = sane(ns.calories_5oz, 50, 300);
    ns.carbs_5oz = sane(ns.carbs_5oz, 0, 25);
    ns.sugar_g_5oz = sane(ns.sugar_g_5oz, 0, 25);
    ns.residual_sugar_g_l = sane(ns.residual_sugar_g_l, 0, 200);
    ns.abv = sane(ns.abv, 4, 22);
    // With published ABV (tech sheet or winery), calories and carbs are
    // calculated below from the real figures; don't let a third party
    // estimate override that.
    if (tech?.nutrition?.abv != null) { ns.calories_5oz = null; ns.carbs_5oz = null; }
    // Estimates only from wine databases and nutrition databases, not from
    // menus or random aggregators.
    // Not from the winery: show the figures, clearly labeled as estimates.
    if (!tech) tech = { checks: [], sources: [], nutrition: { ...EMPTY_NUTRITION }, tech_sheet_url: "", tech_sheet_vintage: "" };
    tech.nutrition = tech.nutrition || { ...EMPTY_NUTRITION };
    const n = tech.nutrition;
    let host = "web search";
    try { host = new URL(ns.source_url).hostname.replace(/^www\./, ""); } catch {}
    const filled = [];
    if (n.calories_5oz == null && ns.calories_5oz != null) { n.calories_5oz = ns.calories_5oz; filled.push("calories"); }
    if (n.carbs_5oz == null && ns.carbs_5oz != null) { n.carbs_5oz = ns.carbs_5oz; filled.push("carbs"); }
    if (n.abv == null && ns.abv != null) n.abv = ns.abv;
    if (n.residual_sugar_g_l == null) {
      const rsl = ns.residual_sugar_g_l ?? (ns.sugar_g_5oz != null ? Math.round((ns.sugar_g_5oz / 0.14787) * 10) / 10 : null);
      if (rsl != null) { n.residual_sugar_g_l = rsl; n.source = "estimate"; filled.push("sugar"); }
    }
    const add = (id, detail) => {
      best[id] = better(best[id], { id, status: "pass", evidence: "estimate", scope: "this_wine", as_of: "", detail, source_url: ns.source_url || "" });
    };
    if (filled.includes("calories")) add("calories", `About ${ns.calories_5oz} calories per 5 oz (estimate via ${host}).`);
    if (filled.includes("carbs")) add("carbs", `About ${ns.carbs_5oz} g carbs per 5 oz (estimate via ${host}).`);
    diag.push({ name: "nutrition-facts", outcome: `estimate from ${host}: ${filled.join(", ") || "nothing new"}`.slice(0, 300) });
  }
  // ABV still missing: take it from the ABV lookup (retail listings).
  {
    const a = await abvLookup;
    if (a && a.abv >= 4 && a.abv <= 22) {
      if (!tech) tech = { checks: [], sources: [], nutrition: { ...EMPTY_NUTRITION }, tech_sheet_url: "", tech_sheet_vintage: "" };
      tech.nutrition = tech.nutrition || { ...EMPTY_NUTRITION };
      if (tech.nutrition.abv == null) {
        tech.nutrition.abv = a.abv;
        diag.push({ name: "abv", outcome: `${a.abv}% from ${a.source_url}`.slice(0, 200) });
      }
    } else diag.push({ name: "abv", outcome: "not found" });
  }
  // Typical values are no longer used: missing figures stay Not verified.
  if (!tech) tech = { checks: [], sources: [], nutrition: { ...EMPTY_NUTRITION }, tech_sheet_url: "", tech_sheet_vintage: "" };
  tech.nutrition = tech.nutrition || { ...EMPTY_NUTRITION };

  // Calories and carbs not published: calculate them from ABV and sugar.
  {
    const n = tech?.nutrition;
    if (n && n.abv != null) {
      const rsForCalc = n.residual_sugar_g_l ?? n.typical?.rs ?? null;
      const sugarG = rsForCalc != null ? rsForCalc * 0.14787 : null;
      // A published figure (winery or lab) wins; anything the model worked out
      // itself is replaced by the standard formula, so numbers are consistent.
      const stated = (c) => c?.status === "pass" && (c.evidence === "winery" || c.evidence === "lab");
      if (!stated(best.calories)) { n.calories_5oz = null; delete best.calories; }
      if (!stated(best.carbs)) { n.carbs_5oz = null; delete best.carbs; }
      if (n.calories_5oz == null) {
        n.calories_5oz = Math.round(148 * (n.abv / 100) * 0.789 * 7 + (sugarG || 0) * 4);
        if (!(best.calories?.status === "pass")) best.calories = { id: "calories", status: "pass", evidence: "estimate", scope: "this_wine", as_of: "", detail: `About ${n.calories_5oz} calories per 5 oz, calculated from ${n.abv}% ABV${sugarG != null ? (n.residual_sugar_g_l != null ? ` and ${n.residual_sugar_g_l} g/L sugar` : ` and typical sugar for a ${n.typical?.style || "wine of this type"}`) : ""}.`, source_url: tech.tech_sheet_url || "" };
      }
      if (n.carbs_5oz == null && sugarG != null) {
        n.carbs_5oz = Math.round((sugarG + 0.5) * 10) / 10;
        if (!(best.carbs?.status === "pass")) best.carbs = { id: "carbs", status: "pass", evidence: "estimate", scope: "this_wine", as_of: "", detail: `About ${n.carbs_5oz} g carbs per 5 oz, calculated from ${n.residual_sugar_g_l != null ? `${n.residual_sugar_g_l} g/L sugar` : `typical sugar for a ${n.typical?.style || "wine of this type"}`}.`, source_url: tech.tech_sheet_url || "" };
      }
    }
  }
  const rs = (tech?.nutrition || {}).residual_sugar_g_l;
  if (rs != null && !tech?.nutrition?.eu_sugar) {
    const perGlass = (rs * 0.14787).toFixed(1);
    const base = best.sugar_under_1g?.status === "pass" || best.sugar_under_1g?.status === "fail"
      ? best.sugar_under_1g
      : { id: "sugar_under_1g", evidence: tech.nutrition.source === "none" ? "lab" : tech.nutrition.source, scope: "this_wine", as_of: "", source_url: tech.tech_sheet_url || "" };
    best.sugar_under_1g = {
      ...base,
      status: Math.round(rs * 14.787) / 100 <= 1 ? "pass" : "fail",
      detail: tech.nutrition.typical?.fields.includes("sugar")
        ? `About ${perGlass} g sugar per 5 oz glass, typical for a ${tech.nutrition.typical.style} (${rs} g/L). Not published for this wine.`
        : `About ${perGlass} g sugar per 5 oz glass (${rs} g/L residual sugar).${base.scope === "related_wine" ? " From another vintage's sheet." : ""}`,
    };
  }
  // Sugar is only reported when verified (lab sheet, winery, importer or
  // certifier). Estimates and typical values are removed here, so every
  // client shows it as Unverified. Calories and carbs were already worked out.
  {
    const sc = best.sugar_under_1g;
    const verified = sc && (sc.status === "pass" || sc.status === "fail") && ["lab", "winery", "certified", "third_party"].includes(sc.evidence);
    if (!verified) {
      const detail = euDisclosure.applicable
        ? "European nutritional information not located online. The nutritional e-label may only be accessible through the QR code printed on the European bottle."
        : "Unverified: no published sugar figure for this wine.";
      best.sugar_under_1g = { id: "sugar_under_1g", status: "unknown", evidence: "none", scope: "this_wine", as_of: "", detail, source_url: "" };
      if (tech?.nutrition) { tech.nutrition.residual_sugar_g_l = null; delete tech.nutrition.sugar_below_g_l; if (["estimate", "typical"].includes(tech.nutrition.source)) tech.nutrition.source = "none"; }
      diag.push({ name: "sugar", outcome: `unverified (${sc ? `${sc.status}/${sc.evidence}` : "none"}), hidden` });
    }
  }
  // Where each finding came from: bottle label, official e-label, winery
  // website, or another named source.
  {
    const own = [site, producerOrigin].map((u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } }).filter(Boolean);
    const prodW = norm(wine.producer).split(" ").filter((w) => w.length > 3);
    for (const c of Object.values(best)) {
      if (!c || c.origin) continue;
      if (c.evidence === "typical") { c.origin = "Typical for this type of wine"; continue; }
      if (c.evidence === "estimate" && !c.source_url) { c.origin = "Calculated estimate"; continue; }
      if (/^Label\b/.test(c.detail || "")) { c.origin = "Bottle label"; continue; }
      let host = "";
      try { host = new URL(c.source_url).hostname.replace(/^www\./, ""); } catch {}
      if (!host) { c.origin = c.evidence === "none" ? "" : "Scan research"; continue; }
      if (/u-label|e-label|scantrust|wine-id|ilabel|winelabel|qr\.wine/.test(host) || /official EU e-label/i.test(c.detail || "")) c.origin = "Official e-label";
      else if (own.some((h) => host.endsWith(h)) || prodW.some((w) => host.includes(w))) c.origin = /\.pdf(\?|$)/i.test(c.source_url) ? "Winery tech sheet" : "Winery website";
      else if (/barnivore\.com$/.test(host)) c.origin = "Barnivore (winery's own reply)";
      else c.origin = `Other source: ${host}`;
    }
  }

  // Honest sourcing: a "winery" statement found on another site (importer,
  // shop) names that site in the detail.
  const ownHosts = [site, producerOrigin, cert?.url].map((u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } }).filter(Boolean);
  const prodWordsAll = norm(wine.producer).split(" ").filter((w) => w.length > 3);
  for (const c of Object.values(best)) {
    if (c.evidence !== "winery" || !c.source_url) continue;
    let host = "";
    try { host = new URL(c.source_url).hostname.replace(/^www\./, ""); } catch { continue; }
    const own = ownHosts.some((h) => host.endsWith(h)) || prodWordsAll.some((w) => host.includes(w)) || /barnivore\.com$/.test(host);
    if (!own && !c.detail.includes(host)) c.detail = `${c.detail} (via ${host})`;
  }

  // The label's dosage term is the winery's own statement of zero dosage.
  const labelText = norm(`${wine.name} ${wine.style}`);
  const zeroTerm = labelText.match(/\b(brut nature|pas dose|dosaggio zero|zero dosage|non dose|brut zero|dosage zero)\b/);
  if (zeroTerm && best.zero_dosage?.status !== "fail" && best.zero_dosage?.status !== "pass") {
    best.zero_dosage = { id: "zero_dosage", status: "pass", evidence: "winery", scope: "this_wine", as_of: "", detail: `Label says "${zeroTerm[1].replace(/\b\w/g, (c) => c.toUpperCase())}": no sugar added at dosage.`, source_url: "" };
  }
  // Sugar in winemaking: residual vs fermentation vs dosage vs sweetening.
  let sugarProfile = null;
  {
    const euList = eu?.ingredients?.length ? eu.ingredients : [];
    const wy = String(wine.vintage || "").match(/(19|20)\d{2}/)?.[0] || "";
    const euEvidence = eu ? (["elabel", "winery", "consortium", "distributor"].includes(eu.kind) ? "winery" : eu.kind === "retailer" && wy && String(eu.vintage || "").includes(wy) ? "third_party" : "estimate") : "none";
    let list = euList, listEvidence = euEvidence, listSource = eu ? { label: eu.kind === "elabel" ? "EU e-label" : "EU ingredient list", url: eu.source_url, origin: eu.kind === "elabel" ? "Official e-label" : "" } : null;
    if (!list.length) {
      const ing = cleanIngredients(await ingredientsLookup, wine);
      if (ing.source && ing.source !== "typical") {
        list = ing.ingredients;
        listEvidence = ["winery", "importer", "elabel"].includes(ing.source) ? "winery" : "estimate";
        listSource = { label: "Ingredient list", url: ing.source_url, origin: "" };
      }
    }
    let shopList = [], shopSource = null;
    if (listEvidence === "estimate" && list.length) {
      shopList = list;
      let host = "";
      try { host = new URL(listSource?.url || "").hostname.replace(/^www\./, ""); } catch {}
      shopSource = { host, url: listSource?.url || "" };
    }
    if (listEvidence === "estimate") list = [];
    const zeroTerm = `${wine.name} ${wine.style}`.match(/brut nature|pas dos[eé]|dosaggio zero|zero dosage|non dos[eé]|brut zero|dosage zero/i)?.[0] || "";
    const built = buildSugarProfile({
      wine, list, listSource, zeroDosageLabel: zeroTerm,
      sheetDosage: sheetNumsSeen?.dosage ? { ...sheetNumsSeen.dosage, url: sheetNumsSeen.url } : null,
      noAddedCheck: best.no_added_sugar,
      shopList, shopSource,
    });
    sugarProfile = built.profile;
    if (built.check) {
      const ev = built.check.status === "fail" ? (listEvidence === "none" || listEvidence === "estimate" ? "winery" : listEvidence) : "none";
      best.no_added_sugar = { id: "no_added_sugar", status: built.check.status, evidence: ev, scope: "this_wine", as_of: "", detail: built.check.detail, source_url: built.check.url || "" };
    }
    diag.push({ name: "sugar-profile", outcome: `ferment ${sugarProfile.fermentation.status}, dosage ${sugarProfile.dosage.status}, sweetening ${sugarProfile.sweetening.status}${sugarProfile.concentrate ? ", concentrate" : ""} -> no_added_sugar ${best.no_added_sugar?.status}` });
  }

  // Zero dosage only applies to sparkling wine.
  const sparkling = /sparkl|spumante|champagne|cava|cr[eé]mant|prosecco|franciacorta|sekt|brut|p[eé]tillant|frizzante|mousseux|espumoso/i.test(`${wine.style} ${wine.name}`);
  if (!sparkling && (!best.zero_dosage || best.zero_dosage.status === "unknown")) {
    best.zero_dosage = { id: "zero_dosage", status: "na", evidence: "none", scope: "this_wine", as_of: "", detail: "Still wine, so dosage does not apply.", source_url: "" };
  }
  // Online claims fill items still not verified. The brand's or winery's own
  // site counts as the winery; distributors and retailers are labeled as such.
  {
    const oc = await claimsLookup;
    diag.push({ name: "t", outcome: "after claims", ms: Date.now() - tLook });
    const used = [];
    const kindOrder = { brand: 0, winery: 0, importer: 1, distributor: 1, retailer: 2 };
    for (const c of [...(oc?.claims || [])].sort((a, b) => (kindOrder[a.source_kind] ?? 3) - (kindOrder[b.source_kind] ?? 3))) {
      const id = LABEL_CLAIM_MAP[c.claim];
      if (!id || !/^https?:\/\//.test(c.url || "")) continue;
      const own = c.source_kind === "brand" || c.source_kind === "winery";
      if (!own && !c.this_wine) continue; // a shop's brand wide blurb is too loose
      if (c.polarity === "no" && c.source_kind === "retailer") continue; // a shop's auto written "not gluten free / not vegan" answer is not a verified negative
      const cur = best[id];
      const dirWide = cur && cur.status === "fail" && c.polarity !== "no" && own && cur.scope === "producer" && /barnivore/i.test(`${cur.origin || ""} ${cur.source_url || ""}`);
      if (!dirWide && cur && (cur.status === "pass" || cur.status === "fail") && ["lab", "certified", "winery", "third_party", "retailer"].includes(cur.evidence)) continue;
      let host = "";
      try { host = new URL(c.url).hostname.replace(/^www\./, ""); } catch {}
      const label = { brand: "Brand website", winery: "Winery website", importer: "Importer", distributor: "Distributor", retailer: "Retailer" }[c.source_kind] || "Online";
      best[id] = { id, status: c.polarity === "no" ? "fail" : "pass", evidence: own ? "winery" : "retailer", scope: own && !c.this_wine ? "producer" : "this_wine", as_of: "",
        detail: `${label} (${host}): "${String(c.quote || CLAIM_TEXT[c.claim]).slice(0, 140)}"`, source_url: c.url, origin: `${label}: ${host}` };
      used.push(`${id}@${host}`);
    }
    diag.push({ name: "online-claims-used", outcome: used.join(" , ").slice(0, 300) || "none" });
  }
  // Hand harvesting stated on the tech sheet in any wording ("manual
  // harvest", "vendemmia manuale"...) counts as hand harvested.
  if (sheetNumsSeen?.handHarvest && !(best.hand_harvested && (best.hand_harvested.status === "pass" || best.hand_harvested.status === "fail"))) {
    best.hand_harvested = { id: "hand_harvested", status: "pass", evidence: "winery", scope: "this_wine", as_of: "", detail: `Tech sheet: "${sheetNumsSeen.handHarvest}" (manual harvest is hand harvesting).`, source_url: sheetNumsSeen.url || "" };
  }
  const checks = ALL_ITEMS.map(
    (i) => best[i.id] || { id: i.id, status: "unknown", evidence: "none", scope: "this_wine", as_of: "", detail: "No public information found.", source_url: "" }
  );
  const nutrition = tech?.nutrition || EMPTY_NUTRITION;
  const seen = new Set();
  const sources = [tech, farm, vegan]
    .flatMap((p) => p?.sources || [])
    .filter((s) => s.url && !seen.has(s.url) && seen.add(s.url))
    .slice(0, 12);

  const ratings = cleanRatings(await ratingsLookup, wine);
  diag.push({ name: "t", outcome: "after ratings", ms: Date.now() - tLook });
  let tasting = cleanTasting(await tastingLookup);

  diag.push({ name: "tasting-found", outcome: tasting ? `${tasting.source}: ${tasting.source_url}` : "none" });
  diag.push({ name: "ratings-found", outcome: String(ratings.length) });

  const result = {
    identified: true,
    wine: { ...wine, tech_sheet_url: tech?.tech_sheet_url || "", tech_sheet_vintage: tech?.tech_sheet_vintage || "", bottled_by: String(id.label_claims?.bottled_by || "").trim() },
    nutrition,
    // Every finding names where it came from; unknowns say none was found.
    checks: checks.map((c) => ({ ...c, origin: c.origin || (c.status === "unknown" || c.evidence === "none" ? "No source found yet" : c.status === "na" ? "Not applicable" : "Scan research") })),
    ratings,
    tasting,
    eu_disclosure: euDisclosure,
    sugar_profile: sugarProfile,
    ingredients: eu?.ingredients?.length
      ? cleanIngredients({ found: true, ingredients: eu.ingredients, source: "elabel", source_url: eu.source_url }, wine)
      : await (async () => {
        const own = cleanIngredients(await ingredientsLookup, wine);
        if (own.ingredients.length) return own;
        const codes = cleanIngredients(await codesIngredientsLookup, wine);
        diag.push({ name: "ingredients-codes-used", outcome: codes.ingredients.length ? `${codes.source} ${codes.source_url}: ${codes.ingredients.join(", ")}`.slice(0, 300) : "none" });
        if (codes.ingredients.length) return codes;
        const gRaw = await grocerIngredientsLookup;
        diag.push({ name: "t", outcome: "after grocer", ms: Date.now() - tLook });
        diag.push({ name: "ingredients-grocer-raw", outcome: gRaw ? `${gRaw.found} ${gRaw.source} ${gRaw.source_url} [${(gRaw.ingredients || []).join(", ")}]`.slice(0, 300) : "no answer" });
        const g = cleanIngredients(gRaw, wine);
        diag.push({ name: "ingredients-grocer-used", outcome: g.ingredients.length ? `${g.source_url}: ${g.ingredients.join(", ")}`.slice(0, 300) : storeListed ? `store statement only: ${storeListed.text} @ ${storeListed.host}` : "none" });
        return storeListed && (g.source === "typical" || g.source === "none" || !g.ingredients.length) ? { ...g, listed: storeListed } : g;
      })(),
    summary: summarize(wine, checks, nutrition),
    sources,
    seconds: Math.round((Date.now() - t0) / 1000),
    debug: diag,
    // Partial: a lookup failed, or any nutrition figure is a typical fill.
    // Partial results are reused for 1 day only, so they get rechecked soon.
    partial: [tech, farm, vegan].some((p) => !p) || Boolean(nutrition?.typical?.fields?.length) || !euDisclosure.sugar && euDisclosure.applicable && euDisclosure.status !== "completed",
  };

  // Complete results are kept 30 days; partial ones (no tech sheet, or a
  // lookup ran out of time) for 1 day, so they get retried soon.
  // A thin result (fewer than 4 of the top 10 known) is not cached: lookups
  // vary run to run, so the next scan gets a fresh try instead of a stored
  // empty answer.
  diag.push({ name: "unlocker", outcome: HAS_UNLOCKER ? `on, ${unlockerCalls} calls${unlockerLastError ? `, last error ${unlockerLastError}` : ""}` : "off" });
  {
    const ol = await onlineLabelLookup;
    diag.push({ name: "t", outcome: "after onlineLabel", ms: Date.now() - tLook });
    if (ol?.claims) {
      const applied = applyLabelClaims(result, ol.claims, true, ol.src);
      Object.assign(result, { checks: applied.checks, nutrition: applied.nutrition, debug: applied.debug });
    }
    // Sulfites and sugar from a tech sheet found on a store or distributor page.
    const sn = ol?.sheetNums;
    if (sn && sn.url) {
      let sh = "";
      try { sh = new URL(sn.url).hostname.replace(/^www\./, ""); } catch {}
      const n = result.nutrition = { ...(result.nutrition || EMPTY_NUTRITION) };
      const set = (id, c) => { const i = result.checks.findIndex((x) => x.id === id); const cur = result.checks[i]; if (cur && (cur.status === "pass" || cur.status === "fail") && ["lab", "certified"].includes(cur.evidence)) return; if (i >= 0) result.checks[i] = c; else result.checks.push(c); };
      if (n.total_so2_mg_l == null && sn.so2_total) {
        n.total_so2_mg_l = sn.so2_total.value;
        if (n.free_so2_mg_l == null && sn.so2_free) n.free_so2_mg_l = sn.so2_free.value;
        set("sulfites", { id: "sulfites", status: "pass", evidence: "lab", scope: "this_wine", as_of: "", detail: `Tech sheet: total SO2 ${sn.so2_total.text} mg/L.`, source_url: sn.url, origin: `Tech sheet on ${sh}` });
      }
      if (n.residual_sugar_g_l == null && sn.rs) {
        n.residual_sugar_g_l = sn.rs.value; n.source = "lab";
        const per5 = sn.rs.value * 0.14787;
        set("sugar_under_1g", { id: "sugar_under_1g", status: Math.round(per5 * 10) / 10 <= 1 ? "pass" : "fail", evidence: "lab", scope: "this_wine", as_of: "", detail: `Tech sheet: ${sn.rs.value} g/L residual sugar${/100/.test(sn.rs.text) ? ` (printed as ${sn.rs.text})` : ""}, about ${per5.toFixed(2)} g per 5 oz.`, source_url: sn.url, origin: `Tech sheet on ${sh}` });
      }
      if (!result.wine.tech_sheet_url) result.wine = { ...result.wine, tech_sheet_url: sn.url };
      // The sheet itself is published: the tech sheet item passes.
      const ts = (result.checks || []).find((c) => c.id === "tech_sheet");
      if (!ts || ts.status !== "pass") set("tech_sheet", { id: "tech_sheet", status: "pass", evidence: "winery", scope: "this_wine", as_of: "", detail: `Tech sheet published for this wine on ${sh}.`, source_url: sn.url, origin: `Tech sheet on ${sh}` });
    }
  }
  // Everything goes into the brain, merged with what it already knew. A thin
  // entry is stored too, but the next scan researches it again (see step 2).
  // An organic certification means non GMO (organic rules, USDA and EU, do not allow GMOs).
  {
    const VER = ["lab", "certified", "winery", "third_party", "retailer"];
    const org = (result.checks || []).find((x) => x.id === "organic");
    const gm = (result.checks || []).find((x) => x.id === "non_gmo");
    const said = `${org?.detail || ""} ${org?.origin || ""}`;
    const orgCertified = org && org.status === "pass" && VER.includes(org.evidence)
      && !/\b(?:not|never|isn'?t|aren'?t|no longer)\b[^.;]{0,25}\bcertified\b|\buncertified\b|\bnot (?:an? )?organic\b/i.test(said)
      && (org.evidence === "certified" || /certif|usda|made with (100% )?organic grapes|euroleaf|organic leaf|\bAB\b|agriculture biologique|ccof|ecocert|demeter|[A-Z]{2}-BIO-\d|organic seal|control body/i.test(said));
    const gmKnown = gm && (gm.status === "pass" || gm.status === "fail") && VER.includes(gm.evidence);
    if (orgCertified && !gmKnown) {
      result.checks = (result.checks || []).filter((x) => x.id !== "non_gmo").concat({ id: "non_gmo", status: "pass", evidence: org.evidence, scope: org.scope || "this_wine", as_of: org.as_of || "", detail: `Certified organic, and organic rules do not allow GMOs. ${org.detail || ""}`.trim(), source_url: org.source_url || "", origin: org.origin || "" });
    }
  }
  // One rule for the sugar verdict, whatever step set it: 1 gram or less per
  // 5 oz, rounded to one decimal the way a label is (1.006 g reads 1.0 g).
  {
    const c = (result.checks || []).find((x) => x.id === "sugar_under_1g");
    const rs = result.nutrition?.residual_sugar_g_l;
    if (c && (c.status === "pass" || c.status === "fail") && rs != null) c.status = Math.round(rs * 0.14787 * 10) / 10 <= 1 ? "pass" : "fail";
  }
  // What the brand states for all its wines on its own site (FAQ, home page).
  {
    const b = (await (evid || Promise.resolve(null)).catch(() => null))?.out?.brand;
    const ownUrl = (u) => /^https?:\/\//.test(u || "");
    const vr = (c) => c && (c.status === "pass" || c.status === "fail") && ["lab", "winery", "certified", "third_party"].includes(c.evidence);
    const cur = (id) => (result.checks || []).find((c) => c.id === id);
    const setC = (c) => { result.checks = (result.checks || []).filter((x) => x.id !== c.id).concat(c); };
    if (b && b.sugar_g_per_5oz != null && b.sugar_applies && ownUrl(b.sugar_url) && b.sugar_g_per_5oz >= 0 && b.sugar_g_per_5oz < 30 && !vr(cur("sugar_under_1g"))) {
      const g = b.sugar_g_per_5oz;
      setC({ id: "sugar_under_1g", status: Math.round(g * 10) / 10 <= 1 ? "pass" : "fail", evidence: "winery", scope: "producer", as_of: "", detail: `${g} g sugar per serving, stated by the brand for its wines: "${String(b.sugar_quote).slice(0, 160)}"`, source_url: b.sugar_url, origin: `Brand website: ${hostOf(b.sugar_url)}` });
      result.nutrition = { ...(result.nutrition || EMPTY_NUTRITION), residual_sugar_g_l: Math.round((g / 0.14787) * 10) / 10, sugar_below_g_l: null, source: "winery" };
      diag.push({ name: "brand-sugar", outcome: `${g} g: ${String(b.sugar_quote).slice(0, 120)} @ ${b.sugar_url}` });
    }
    if (b && b.sulfites_quote && ownUrl(b.sulfites_url) && /\d/.test(b.sulfites_quote) && !vr(cur("sulfites"))) {
      setC({ id: "sulfites", status: "pass", evidence: "winery", scope: "producer", as_of: "", detail: `Brand statement for its wines: "${String(b.sulfites_quote).slice(0, 160)}"`, source_url: b.sulfites_url, origin: `Brand website: ${hostOf(b.sulfites_url)}` });
      diag.push({ name: "brand-sulfites", outcome: `${String(b.sulfites_quote).slice(0, 120)} @ ${b.sulfites_url}` });
    }
  }
  // Sources shown on the result: every page a finding rests on, then the
  // other pages that were read for this wine (brand site first).
  {
    const e = await (evid || Promise.resolve(null)).catch(() => null);
    const seenS = new Set();
    const list = [];
    const add = (url, title) => {
      if (!/^https?:\/\//.test(url || "")) return;
      const k = url.replace(/[#?].*$/, "").replace(/\/$/, "").replace(/^https?:\/\/(www\.)?/, "");
      if (seenS.has(k)) return; seenS.add(k);
      list.push({ url, title });
    };
    const nice = (u) => { try { const x = new URL(u); return `${x.hostname.replace(/^www\./, "")}${x.pathname.length > 1 ? x.pathname.replace(/\/$/, "").slice(0, 60) : ""}`; } catch { return u; } };
    if (result.wine?.tech_sheet_url) add(result.wine.tech_sheet_url, `Tech sheet: ${nice(result.wine.tech_sheet_url)}`);
    for (const c of result.checks || []) if ((c.status === "pass" || c.status === "fail") && c.source_url) add(c.source_url, `${(c.origin || "Source").replace(/:.*$/, "")}: ${nice(c.source_url)}`);
    const KIND = { "brand-wide": "Brand website", winery: "Brand website", importer: "Importer", distributor: "Distributor", retailer: "Retailer", certifier: "Certifier" };
    for (const p of e?.packet?.pages || []) add(p.url, `${KIND[p.kind] || "Page read"}: ${nice(p.url)}`);
    for (const u of storePagesRead) add(u, `Store page read: ${nice(u)}`);
    for (const x of result.sources || []) add(x.url, x.title || nice(x.url));
    result.sources = list.slice(0, 16);
  }
  // A vintage with no sugar figure of its own borrows the verified figure
  // saved for the same wine without a year (sugar barely moves year to year).
  if (cache && !nobrain && /^(19|20)\d{2}$/.test(String(wine.vintage || "").trim())) {
    const mine = (result.checks || []).find((c) => c.id === "sugar_under_1g");
    const ver = (c) => isKnown(c) && ["lab", "winery", "certified", "third_party"].includes(c.evidence);
    if (!ver(mine) && !ver((prior?.result?.checks || []).find((c) => c.id === "sugar_under_1g"))) {
      const nv = await cache.get((await resolveBrainKey(cache, { ...wine, vintage: "" })).key).catch(() => null);
      const theirs = (nv?.result?.checks || []).find((c) => c.id === "sugar_under_1g");
      const tn = nv?.result?.nutrition || {};
      if (ver(theirs) && (tn.residual_sugar_g_l != null || tn.sugar_below_g_l != null)) {
        const note = " Figure published for this wine without a vintage year.";
        result.checks = (result.checks || []).filter((c) => c.id !== "sugar_under_1g").concat({ ...theirs, detail: `${theirs.detail || ""}${(theirs.detail || "").includes(note.trim()) ? "" : note}` });
        result.nutrition = { ...(result.nutrition || EMPTY_NUTRITION), residual_sugar_g_l: tn.residual_sugar_g_l ?? null, sugar_below_g_l: tn.sugar_below_g_l ?? null, eu_sugar: tn.eu_sugar, sugar_kind: tn.sugar_kind, source: (result.nutrition?.source && result.nutrition.source !== "none") ? result.nutrition.source : tn.source };
        diag.push({ name: "sugar-other-vintage", outcome: `borrowed from the no year entry: ${theirs.status}/${theirs.evidence}` });
      }
    }
  }
  const merged = mergeBrain(result, prior?.result);
  const final = merged.result;
  const now = Date.now();
  const entry = { first_at: prior?.first_at || now, updated_at: now, cached_at: now, scans: (prior?.scans || 0) + 1, rev: BRAIN_REV };
  diag.push({ name: "brain-store", outcome: `${prior ? `merged, ${merged.added} new facts` : "new entry"} (${topKnown(final)}/10 known)` });
  if (cache && !nobrain && key.replace(/_/g, "")) await cache.set(key, { ...entry, result: { ...final, debug: undefined } }).catch(() => {});
  return applyLabelClaims({ ...final, debug: diag, brain: { ...entry, added: prior ? merged.added : null, rescan: Boolean(prior) } }, id.label_claims, image);
}

// What the bottle itself prints (front and back label) counts as the winery's
// own statement. Applied last, also to saved results, so a photo scan always
// shows what is on the label. A stronger source (lab sheet, certifier) or a
// verified fail is kept.
function applyLabelClaims(result, lc, image, src = { name: "Bottle label", url: "" }) {
  const W = src.name;
  if (!image || !lc) return result;
  const out = { ...result, checks: (result.checks || []).map((c) => ({ ...c })), nutrition: { ...(result.nutrition || EMPTY_NUTRITION) } };
  const n = out.nutrition;
  const quote = lc.printed_text ? ` ("${String(lc.printed_text).slice(0, 80)}")` : "";
  const used = [];
  const put = (id, status, detail) => {
    const i = out.checks.findIndex((c) => c.id === id);
    const cur = i >= 0 ? out.checks[i] : null;
    if (cur && (cur.status === "pass" || cur.status === "fail") && ["lab", "certified"].includes(cur.evidence)) return;
    // The bottle's own statement about this wine outranks a producer wide directory answer (Barnivore).
    const directoryWide = cur && cur.scope === "producer" && /barnivore/i.test(`${cur.origin || ""} ${cur.source_url || ""}`);
    if (cur && cur.status === "fail" && cur.status !== status && ["winery", "third_party"].includes(cur.evidence) && !directoryWide) return;
    const c = { id, status, evidence: "winery", scope: "this_wine", as_of: "", detail, source_url: src.url || "", origin: W };
    if (i >= 0) out.checks[i] = c; else out.checks.push(c);
    used.push(id);
  };
  const num = (v) => (typeof v === "number" && isFinite(v) ? v : null);
  const abv = num(lc.abv);
  if (abv != null && abv > 0 && abv < 25) { n.abv = abv; put("abv", "pass", `${W}: ${abv}% alcohol.`); }
  const cal = num(lc.calories_per_5oz);
  if (cal != null && cal > 0) {
    n.calories_5oz = Math.round(cal);
    put("calories", "pass", `${W}: ${Math.round(cal)} calories per 5 oz serving.`);
  }
  const carbs = num(lc.carbs_g_per_5oz);
  if (carbs != null) { n.carbs_5oz = carbs; put("carbs", "pass", `${W}: ${carbs} g carbs per 5 oz serving.`); }
  const sugar = num(lc.sugar_g_per_5oz);
  const sugarCheck = out.checks.find((c) => c.id === "sugar_under_1g");
  const sugarStrong = sugarCheck && ["lab", "certified"].includes(sugarCheck.evidence) && sugarCheck.status !== "unknown";
  if (!sugarStrong && sugar != null) {
    n.residual_sugar_g_l = Math.round((sugar / 0.14787) * 10) / 10;
    n.source = "winery";
    put("sugar_under_1g", sugar <= 1 ? "pass" : "fail", `${W}: ${sugar} g sugar per 5 oz serving.`);
  } else if (!sugarStrong && lc.sugar_under_1g) {
    n.residual_sugar_g_l = null;
    n.sugar_below_g_l = 6.7;
    n.source = "winery";
    put("sugar_under_1g", "pass", `${W}: less than 1 g sugar per 5 oz serving${quote}.`);
  }
  for (const claim of lc.claims || []) {
    const id = LABEL_CLAIM_MAP[claim];
    if (id) put(id, "pass", `${W} says "${CLAIM_TEXT[claim] || claim}"${quote}.`);
  }
  // "Made with organic grapes" printed on the label is an organic claim, even
  // when it was not tagged as one.
  const orgWords = String(lc.printed_text || "").match(LABEL_ORGANIC_RE);
  if (orgWords) put("organic", "pass", `${W} says "${orgWords[0]}"${quote}.`);
  // A winery vegan answer that covers its wines made with organic grapes
  // applies to a bottle that says so.
  {
    const vg = out.checks.find((c) => c.id === "vegan");
    const org = out.checks.some((c) => c.id === "organic" && c.status === "pass");
    if (vg && vg.status === "fail" && /barnivore/i.test(`${vg.origin || ""} ${vg.detail || ""}`) && veganByOrganic(vg.detail, org)) {
      Object.assign(vg, { status: "pass", scope: "this_wine", detail: `${vg.detail} This bottle is made with organic grapes, so it is vegan by the winery's answer.` });
      used.push("vegan");
    }
  }
  // Manual harvest on the label is the same as hand harvested, whatever the
  // model flagged.
  const hhLabel = String(lc.printed_text || "").match(HAND_HARVEST_RE);
  if (hhLabel && !used.includes("hand_harvested")) put("hand_harvested", "pass", `${W} says "${hhLabel[0]}" (manual harvest is hand harvesting)${quote}.`);
  out.debug = [...(out.debug || []), { name: W === "Bottle label" ? "label-claims" : "online-label-claims", outcome: `${used.join(", ") || "none"}: ${lc.printed_text || ""}`.slice(0, 300) }];
  return out;
}

// ---------- demo mode (no API key) ----------

function demoResult() {
  const pass = (id, evidence, detail, scope = "this_wine", as_of = "") => ({ id, status: "pass", evidence, scope, as_of, detail, source_url: null });
  const unk = (id) => ({ id, status: "unknown", evidence: "none", scope: "this_wine", as_of: "", detail: "No public information found.", source_url: null });
  const known = {
    tech_sheet: pass("tech_sheet", "lab", "Tech sheet with lab analysis numbers."),
    sugar_under_1g: pass("sugar_under_1g", "winery", "0.59 g total sugars per 5 oz (0,4 g / 100 ml on the EU label)."),
    no_added_sugar: pass("no_added_sugar", "winery", "Winery states no sugar or concentrate added."),
    calories: pass("calories", "estimate", "About 108 calories per 5 oz, calculated from ABV and sugar."),
    carbs: pass("carbs", "estimate", "About 0.8 g carbs per 5 oz, calculated."),
    abv: pass("abv", "lab", "12.5% ABV on the tech sheet."),
    vegan: pass("vegan", "winery", "Winery states no animal proteins are used in any of its wines.", "producer", "March 2020"),
    non_gmo: pass("non_gmo", "winery", 'Tech sheet says "NO OGM": not derived from GMOs.', "related_wine", "Extra Dry sheet"),
    zero_dosage: pass("zero_dosage", "winery", "Brut Nature: no sugar added at dosage."),
    organic: pass("organic", "certified", "EU organic certified vineyards."),
    sustainable: pass("sustainable", "certified", "Equalitas sustainability certified."),
    hand_harvested: pass("hand_harvested", "winery", "Grapes picked by hand in September."),
    sulfites: pass("sulfites", "lab", "Total SO2 78 mg/L, free 22 mg/L. Sulfites added."),
    origin: pass("origin", "certified", "Prosecco DOC Treviso, Italy."),
    grape_variety: pass("grape_variety", "winery", "100% Glera."),
    vintage: pass("vintage", "winery", "2024 vintage."),
    family_owned: pass("family_owned", "winery", "Third generation family estate."),
  };
  const euDemo = {
    applicable: true, note: "2024 vintage: produced after 8 December 2023.", status: "completed",
    checked: ["u-label.com", "tannico.it", "vinello.de"], qr: null, message: "",
    sugar: { per_5oz: 0.59, upper_bound: false, original: "0,4 g / 100 ml", kind: "total sugars", source_type: "Verified European E-Label", host: "u-label.com", url: "https://u-label.com/demo", vintage: "2024", vintage_verified: true },
    calories: { per_5oz: 109, per_100ml: 74, original: "311 kJ / 74 kcal" },
    carbs: { per_5oz: 1.9, per_100ml: 1.3, original: "1,3 g" },
    abv: 12.5,
    ingredients: ["Grapes", "Preservative: sulphites", "Packaging gas: nitrogen"],
    allergens: ["Sulphites"],
    additives: [],
    source: { type: "Verified European E-Label", verified_elabel: true, host: "u-label.com", url: "https://u-label.com/demo", vintage: "2024", vintage_verified: true, bottle_size: "0.75 l" },
  };
  return {
    sugar_profile: {
      sparkling: true,
      fermentation: { status: "used", detail: "EU e-label lists Sugar; with zero dosage this is sugar used during the second fermentation (tirage), consumed by the yeast.", origin: "Official e-label", url: "https://u-label.com/demo" },
      dosage: { status: "none", detail: 'Label says "Brut Nature": no sweetening dosage added. This does not mean zero residual sugar.', origin: "Bottle label", url: "" },
      sweetening: { status: "none_stated", detail: "Winery states no sugar or concentrate added.", origin: "Winery website", url: "" },
      concentrate: null,
    },
    eu_disclosure: euDemo,
    demo: true,
    identified: true,
    wine: {
      name: "Sample Prosecco Brut Nature (demo)", producer: "Demo Estate", vintage: "2024", region: "Treviso",
      country: "Italy", grapes: "Glera", style: "Sparkling, Brut Nature", tech_sheet_url: null, tech_sheet_vintage: null,
    },
    nutrition: { abv: 12.5, residual_sugar_g_l: 4, eu_sugar: true, sugar_kind: "total_sugars", calories_5oz: 109, carbs_5oz: 1.9, total_so2_mg_l: 78, free_so2_mg_l: 22, ph: 3.3, ta_g_l: 5.8, source: "winery" },
    checks: ALL_ITEMS.map((i) => known[i.id] || unk(i.id)),
    tasting: { notes: "Pale straw with fine bubbles. Crisp green apple and white flowers, with a dry, mineral finish.", flavors: ["green apple", "white flowers", "citrus", "mineral"], pairings: ["oysters", "sushi", "fried appetizers"], source: "winery", source_url: "" },
    ratings: [
      { publication: "Wine Enthusiast", score: 91, scale: 100, vintage: "2024", source_url: "" },
      { publication: "James Suckling", score: 90, scale: 100, vintage: "2023", source_url: "" },
      { publication: "Decanter", score: 88, scale: 100, vintage: "2022", source_url: "" },
    ],
    summary: "Demo result. Add an ANTHROPIC_API_KEY on the server to scan real bottles. This sample shows how a well documented sparkling wine looks.",
    sources: [],
  };
}

async function runDemo(send) {
  const steps = [
    ["search", "Demo Estate Pinot Grigio 2024 technical sheet"],
    ["fetch", "demo-estate.example/tech-sheet.pdf"],
    ["search", "Demo Estate organic certification vegan"],
  ];
  for (const [type, text] of steps) {
    send({ type, text });
    await new Promise((r) => setTimeout(r, 700));
  }
  return demoResult();
}

// Runs a scan and attaches what it cost (tokens, web searches, dollars) as result.cost.
async function runScan(input, send, cache) {
  const usage = createUsage();
  usage.testSonnet = Boolean(input && input.testSonnet);
  usage.noPacket = Boolean(input && input.noPacket);
  usage.storeTest = Boolean(input && input.storeTest);
  const result = await usageScope.run(usage, () => runScanInner(input, send, cache));
  if (result && typeof result === "object") result.cost = summarizeUsage(usage);
  return result;
}

module.exports = { runScan, runDemo, HAS_KEY, HAS_UNLOCKER, mergeBrain, brainKey };
