const STATIC_ARTICLES = [
  {
    id: "free-1",
    tag: "મફત સમાચાર",
    locked: false,
    title: "અમદાવાદમાં મેટ્રો વિસ્તરણના નવા તબક્કાની કામગીરી ઝડપી બની",
    excerpt:
      "શહેરના પશ્ચિમ અને પૂર્વ વિસ્તારોને જોડતી મેટ્રો લાઇન પર દૈનિક મુસાફરોની સંખ્યામાં સતત વધારો જોવા મળી રહ્યો છે.",
  },
  {
    id: "pro-1",
    tag: "સબ્સ્ક્રાઇબર વિશેષ",
    locked: true,
    title: "સૌરાષ્ટ્રના કૃષિ નિકાસ ક્ષેત્રે આ વર્ષે નવો વિક્રમ સર્જાવાની શક્યતા",
    excerpt:
      "બંદરો પર લોજિસ્ટિક્સ સુવિધાઓ મજબૂત થતાં સ્થાનિક ખેડૂતો અને વેપારીઓને આંતરરાષ્ટ્રીય બજારમાં સીધો લાભ મળી રહ્યો છે.",
  },
  {
    id: "pro-2",
    tag: "સબ્સ્ક્રાઇબર વિશેષ",
    locked: true,
    title: "ગુજરાતના ગ્રીન એનર્જી પ્રોજેક્ટ્સમાં રોકાણનું વિસ્તરણ",
    excerpt:
      "સૌર અને પવન ઊર્જા ક્ષેત્રે નવી નીતિઓ હેઠળ રાજ્યમાં આગામી બે વર્ષમાં અનેક મહત્વપૂર્ણ એકમો કાર્યરત થશે.",
  },
];

const PLANS = [
  {
    code: "MONTHLY_PASS",
    nameGu: "માસિક ડિજિટલ પાસ",
    nameEn: "Monthly Digital Pass",
    priceLabel: "₹99",
    duration: "30 દિવસ • એક-વખતનું પેમેન્ટ",
  },
  {
    code: "ANNUAL_PASS",
    nameGu: "વાર્ષિક ડિજિટલ પાસ",
    nameEn: "Annual Digital Pass",
    priceLabel: "₹499",
    duration: "365 દિવસ • એક-વખતનું પેમેન્ટ",
  },
];

export default function HomePage() {
  return (
    <main className="mx-auto max-w-4xl px-4 py-10 sm:px-6">
      <header className="border-b border-slate-200 pb-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-amber-700">
              Razorpay Test Mode Demo
            </p>
            <h1 className="mt-1 text-3xl font-bold text-slate-900">
              ગુજરાત સમાચાર પોર્ટલ
            </h1>
            <p className="mt-1 text-sm text-slate-600">
              Gujarat News Portal — Minimal one-time digital subscription demo
            </p>
          </div>
          <span className="rounded-full border border-slate-300 bg-white px-3 py-1 text-xs font-medium text-slate-700">
            Phase 1 Foundation
          </span>
        </div>
      </header>

      <section className="mt-8">
        <h2 className="text-lg font-semibold text-slate-900">મુખ્ય સમાચાર (Preview)</h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-3">
          {STATIC_ARTICLES.map((article) => (
            <article
              key={article.id}
              className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-4 shadow-xs"
            >
              <div>
                <span
                  className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-medium ${
                    article.locked
                      ? "bg-amber-50 text-amber-800 border border-amber-200"
                      : "bg-emerald-50 text-emerald-800 border border-emerald-200"
                  }`}
                >
                  {article.tag}
                </span>
                <h3 className="mt-3 text-base font-semibold leading-snug text-slate-900">
                  {article.title}
                </h3>
                <p className="mt-2 text-sm text-slate-600">{article.excerpt}</p>
              </div>
            </article>
          ))}
        </div>
      </section>

      <section className="mt-10">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-lg font-semibold text-slate-900">
            ડિજિટલ સબ્સ્ક્રિપ્શન પ્લાન (One-Time Payment)
          </h2>
          <span className="text-xs text-slate-500">
            No recurring billing • Checkout opens in Phase 2
          </span>
        </div>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          {PLANS.map((plan) => (
            <div
              key={plan.code}
              className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h3 className="text-base font-semibold text-slate-900">
                    {plan.nameGu}
                  </h3>
                  <p className="text-xs text-slate-500">{plan.nameEn}</p>
                </div>
                <span className="text-2xl font-bold text-slate-900">
                  {plan.priceLabel}
                </span>
              </div>
              <p className="mt-3 text-sm text-slate-600">{plan.duration}</p>
              <button
                type="button"
                disabled
                className="mt-4 w-full cursor-not-allowed rounded-lg bg-slate-200 px-4 py-2 text-sm font-medium text-slate-500"
              >
                Razorpay Checkout — Phase 2
              </button>
            </div>
          ))}
        </div>
      </section>
    </main>
  );
}
