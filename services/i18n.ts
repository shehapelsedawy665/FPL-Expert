/**
 * Tiny translation layer.
 *
 * Only the strings the templates ask for are translated, and every call passes
 * the English text as a fallback, so a missing Arabic key degrades to English
 * instead of showing a raw key.
 */

export type Lang = "en" | "ar";

export const DEFAULT_LANG: Lang = "en";

const ARABIC: Record<string, string> = {
  // Chrome
  "nav.players": "اللاعبين",
  "nav.myteam": "فريقي",
  "nav.press": "غرفة الأخبار",
  "nav.leagues": "الدوريات",
  "nav.live": "مباشر",
  "nav.catchup": "اللحاق",
  "nav.insights": "تحليلات",
  "nav.experts": "الخبراء",
  "nav.language": "English",
  "common.back_leagues": "رجوع للدوريات",
  "common.my_team": "فريقي",
  "common.enter_team": "افتح صفحة فريقي مرة واحدة برقم فريقك، وبعدها ارجع هنا.",

  // Leagues
  "leagues.eyebrow": "الدوريات المصغرة",
  "leagues.title": "دورياتك",
  "leagues.intro": "مركزك في كل دوري، الفرق بينك وبين الأول، والفرق اللي حواليك.",
  "leagues.unavailable": "الدوريات مش متاحة",
  "leagues.empty": "مفيش دوريات مصغرة لرقم الفريق ده. الدوريات العامة مستبعدة بقصد.",
  "leagues.rank_of": "من",
  "leagues.not_in": "مش في الدوري ده",
  "leagues.points_behind": "نقطة، متأخر عن الأول بـ",
  "leagues.tap": "اضغط على اسم أي فريق عشان تشوف تشكيلته.",
  "leagues.team": "الفريق",
  "leagues.manager": "المدير",
  "leagues.pts": "نقط",
  "leagues.gap": "الفرق",
  "leagues.you": "انت",

  // Rival
  "rival.eyebrow": "استطلاع الخصم",
  "rival.unavailable": "الفريق مش متاح",
  "rival.need_team": "افتح فريقي مرة واحدة برقم فريقك عشان تشوف اللاعبين المشتركين واللاعبين اللي واحد منكم بس عنده.",
  "rival.this_gw": "الجيم ويك ده",
  "rival.their_calls": "قراراتهم",
  "rival.captain": "الكابتن",
  "rival.chip": "الشيب اللي لعبوه",
  "rival.gw_points": "نقط الجيم ويك",
  "rival.squad": "التشكيلة",
  "rival.their_15": "الـ١٥ بتوعهم",
  "rival.differentials": "الفرق بينكم",
  "rival.they_own": "عندهم وانت لأ",
  "rival.you_own": "عندك وهم لأ",
  "rival.same": "نفس الـ١٥ بتوعك.",
  "rival.moves": "التحويلات",
  "rival.latest": "آخر تحويلاتهم",
  "rival.in": "دخل",
  "rival.out": "خرج",

  // Live
  "live.eyebrow_live": "مباشر الآن",
  "live.eyebrow_last": "آخر جيم ويك",
  "live.title": "الجيم ويك",
  "live.intro_live": "النقط بتتحدث مع الماتشات.",
  "live.intro_last": "الجيم ويك ده خلص، فالأرقام نهائية.",
  "live.projection_note": "التوقعات مبنية على متوسط كل لاعب في الموسم، فهي تقدير مش وعد.",
  "live.unavailable": "النقط المباشرة مش متاحة",
  "live.your_team": "فريقك",
  "live.points": "نقطة",
  "live.projected": "المتوقع",
  "live.played": "لاعب لعبوا",
  "live.toplay": "لسه هيلعبوا",
  "live.captain_returned": "الكابتن جاب",
  "live.bench": "الاحتياطي",
  "live.minileague": "دوري مصغر",
  "live.teams": "فريق",
  "live.vs_you": "عنك",

  // Catch-up
  "catchup.eyebrow": "خطة اللحاق",
  "catchup.title": "تقليل الفرق",
  "catchup.intro": "لكل دوري: الفرق بينك وبين الأول، وكام نقطة في الأسبوع محتاجها، واللاعبين اللي قليلين الانتشار وممكن يجيبوها.",
  "catchup.unavailable": "الخطة مش متاحة",
  "catchup.need_team": "افتح فريقي مرة واحدة برقم فريقك عشان تشوف بعدك عن الأول.",
  "catchup.behind": "متأخر عن",
  "catchup.that_is": "يعني",
  "catchup.per_gw": "نقطة في الجيم ويك على مدى",
  "catchup.weeks": "جيم ويك",
  "catchup.top": "انت الأول في الدوري ده بفارق",
  "catchup.diffs": "لاعبين يستاهلوا، ومحدش فوقك عندهم",
  "catchup.owned": "الانتشار",
  "catchup.xp_note": "التوقع محسوب من متوسط النقط والفورمة وصعوبة الماتشات. ده ترشيح تفكر فيه، مش وعد.",
  "catchup.comfortable": "مريح",
  "catchup.doable": "ممكن",
  "catchup.hard": "صعب",
  "catchup.unrealistic": "شبه مستحيل",

  // Insights
  "insights.eyebrow": "تحليلات",
  "insights.title": "الماتشات، الأسعار، الشيبس",
  "insights.from_gw": "من الجيم ويك",
  "insights.weeks_left": "جيم ويك باقيين في الموسم",
  "insights.unavailable": "التحليلات مش متاحة",
  "insights.ticker": "صعوبة الماتشات",
  "insights.softest": "الأسهل الأول",
  "insights.next6": "الـ٦ الجايين",
  "insights.ticker_note": "متوسط صعوبة الماتشات في الـ٦ جيم ويك الجايين، الأسهل فوق. ٢ سهل و٥ صعب جدا.",
  "insights.avg": "المتوسط",
  "insights.soft_games": "ماتشات سهلة",
  "insights.prices": "متابعة الأسعار",
  "insights.market": "سوق النهاردة",
  "insights.rise": "متوقع يغلى",
  "insights.fall": "متوقع يرخيص",
  "insights.should_rise": "متوقع يغلى النهاردة",
  "insights.should_fall": "متوقع يرخيص النهاردة",
  "insights.way_there": "من الطريق للحد",
  "insights.nothing_rise": "مفيش حاجة قريبة من الغلو دلوقتي.",
  "insights.nothing_fall": "مفيش حاجة قريبة من الرخص دلوقتي.",
  "insights.price_note": "FPL بيغيّر الأسعار مرة في اليوم، فدي قائمة للنهاردة مش سعر لحظي.",
  "insights.chips": "الشيبس",
  "insights.chips_left": "اللي فاضلك",
  "insights.available": "متاح",
  "insights.played_gw": "اتلعب في جيم ويك",
  "insights.chip_note": "الشيبس بترجع في نص الموسم. خطة الشيبس في صفحة فريقي بتقول تلعب ولا لأ الجيم ويك ده.",
};

const ARABIC_NUMBERS: Array<[string, string]> = [
  ["0", "٠"],
  ["1", "١"],
  ["2", "٢"],
  ["3", "٣"],
  ["4", "٤"],
  ["5", "٥"],
  ["6", "٦"],
  ["7", "٧"],
  ["8", "٨"],
  ["9", "٩"],
];

export function normalizeLang(value: any): Lang {
  const raw = String(value || "").trim().toLowerCase();
  return raw === "ar" ? "ar" : DEFAULT_LANG;
}

export function isRtl(lang: Lang): boolean {
  return lang === "ar";
}

/** Arabic-Indic digits, the way numbers are written in Egyptian text. */
export function localizeDigits(value: any, lang: Lang): string {
  const text = String(value ?? "");
  if (lang !== "ar") return text;
  return ARABIC_NUMBERS.reduce((result, [latin, arabic]) => result.split(latin).join(arabic), text);
}

export function translate(lang: Lang, key: string, fallback?: string): string {
  if (lang === "ar") {
    const arabic = ARABIC[key];
    if (arabic) return arabic;
  }
  return fallback || key;
}
