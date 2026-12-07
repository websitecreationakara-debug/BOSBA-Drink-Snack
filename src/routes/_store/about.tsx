import { createFileRoute, Link } from "@tanstack/react-router";

const SITE = "https://bosbadrinksnack.com";

export const Route = createFileRoute("/_store/about")({
  head: () => ({
    meta: [
      { title: "About Us — BOSBA Drink Snack" },
      {
        name: "description",
        content:
          "BOSBA Drink Snack brings premium wine, spirits, beer, and snacks to your door in Phnom Penh, delivered fast.",
      },
    ],
    links: [{ rel: "canonical", href: `${SITE}/about` }],
  }),
  component: About,
});

function About() {
  return (
    <div className="mx-auto max-w-3xl px-6 py-12 md:py-16">
      <h1 className="font-display font-semibold tracking-tight text-3xl md:text-4xl">About Us</h1>

      <div className="mt-8 space-y-8 text-[15px] leading-relaxed text-muted-foreground [&_h2]:font-display [&_h2]:font-semibold [&_h2]:text-lg [&_h2]:text-foreground [&_h2]:mt-8 [&_h2]:mb-2 [&_a]:text-brand [&_a]:underline">
        <p>
          BOSBA Drink Snack brings a curated range of drinks and snacks to your door in Phnom
          Penh — from plum wine, shochu, and premium beer to whiskey and liquor, alongside
          pre-mixed drinks, soft drinks, tea &amp; matcha, coffee &amp; water, and a range of
          convenient snacks and desserts.
        </p>

        <div>
          <h2>What we sell</h2>
          <p>
            Our catalog spans wine, shochu, premium beer, whiskey, and other liquor, plus
            pre-mixed drinks, soft drinks, tea &amp; matcha, coffee &amp; water, and snacks.
            Browse the full range in our <Link to="/shop">shop</Link>.
          </p>
        </div>

        <div>
          <h2>Responsible drinking</h2>
          <p>
            Many of our products are alcoholic beverages sold only to customers of legal
            purchasing age in Cambodia. We encourage responsible consumption and don't market
            alcohol to minors.
          </p>
        </div>

        <div>
          <h2>Delivery in Phnom Penh</h2>
          <p>
            We deliver across Phnom Penh, with pickup available directly from our store. See our{" "}
            <Link to="/shipping-policy">Shipping Policy</Link> for delivery areas, timing, and
            fees.
          </p>
        </div>

        <div>
          <h2>Get in touch</h2>
          <p>
            BOSBA Drink Snack
            <br />
            Sangkat Tuol Svay Prey Ti Muoy, Phnom Penh, Cambodia
            <br />
            Phone: <a href="tel:+85599361350">+855 99 361 350</a>
            <br />
            Email: <a href="mailto:contact@bosbadrinksnack.com">contact@bosbadrinksnack.com</a>
            <br />
            Telegram: <a href="https://t.me/bosbadrinksnack_bot">@bosbadrinksnack_bot</a>
          </p>
        </div>
      </div>
    </div>
  );
}
