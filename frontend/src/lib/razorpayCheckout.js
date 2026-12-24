const CHECKOUT_SCRIPT_URL = "https://checkout.razorpay.com/v1/checkout.js";

let scriptPromise = null;

export function loadRazorpayCheckout() {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Checkout can only run in the browser."));
  }
  if (typeof window.Razorpay === "function") {
    return Promise.resolve(window.Razorpay);
  }
  if (scriptPromise) {
    return scriptPromise;
  }

  scriptPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${CHECKOUT_SCRIPT_URL}"]`);
    if (existing) {
      existing.addEventListener("load", () => {
        if (typeof window.Razorpay === "function") resolve(window.Razorpay);
        else {
          scriptPromise = null;
          reject(new Error("Razorpay Checkout failed to initialize."));
        }
      });
      existing.addEventListener("error", () => {
        scriptPromise = null;
        reject(new Error("Failed to load Razorpay Checkout script. Check your network connection."));
      });
      return;
    }

    const script = document.createElement("script");
    script.src = CHECKOUT_SCRIPT_URL;
    script.async = true;
    script.onload = () => {
      if (typeof window.Razorpay === "function") {
        resolve(window.Razorpay);
      } else {
        scriptPromise = null;
        reject(new Error("Razorpay Checkout failed to initialize."));
      }
    };
    script.onerror = () => {
      scriptPromise = null;
      script.remove();
      reject(new Error("Failed to load Razorpay Checkout script. Check your network connection."));
    };
    document.body.appendChild(script);
  });

  return scriptPromise;
}
