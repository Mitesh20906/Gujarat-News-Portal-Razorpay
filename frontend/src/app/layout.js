import "./globals.css";
import { AuthProvider } from "@/components/AuthProvider";
import Navbar from "@/components/Navbar";

export const metadata = {
  title: "ગુજરાત સમાચાર પોર્ટલ — Gujarat News Portal",
  description:
    "Minimal regional Gujarati news portal demonstrating one-time digital subscription payments in Razorpay test mode.",
};

export default function RootLayout({ children }) {
  return (
    <html lang="gu">
      <body className="flex min-h-screen flex-col antialiased">
        <AuthProvider>
          <Navbar />
          <div className="flex-1">{children}</div>
          <footer className="mt-14 border-t border-stone-200 bg-[#fdfcf8] px-4 py-6 text-center text-xs text-stone-500">
            <p className="font-medium text-stone-700">
              ગુજરાત સમાચાર પોર્ટલ (Gujarat News Portal)
            </p>
            <p className="mt-1">
              One-time digital pass demo powered by Razorpay Test Mode • No recurring billing • No real charges
            </p>
          </footer>
        </AuthProvider>
      </body>
    </html>
  );
}
