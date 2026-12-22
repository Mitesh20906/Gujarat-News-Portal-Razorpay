import "./globals.css";

export const metadata = {
  title: "ગુજરાત સમાચાર પોર્ટલ — Gujarat News Portal",
  description:
    "Minimal regional Gujarati news portal demonstrating one-time digital subscription payments in Razorpay test mode.",
};

export default function RootLayout({ children }) {
  return (
    <html lang="gu">
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}
