// Resolve displayable customer identity for an order (lean object).
// Registered orders: populated `userId` { username, email, phone }.
// Guest orders: `userId: null` + `guestContact` { name, email, phone }.
// Fallback: registered name -> guest name -> shipping name -> email -> "Unknown".
const clean = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

function getOrderCustomer(order) {
  if (!order) return { name: "Unknown", email: null, phone: null, isGuest: false };
  const user = order.userId && typeof order.userId === "object" ? order.userId : null;
  const guest = order.guestContact || null;
  const shipping = order.shippingAddress || null;
  const email = clean(user?.email) || clean(guest?.email) || clean(order.customerEmail) || null;
  const name =
    clean(user?.username) ||
    clean(user?.name) ||
    clean(guest?.name) ||
    clean(shipping?.fullName) ||
    clean(shipping?.name) ||
    clean(order.customerName) ||
    email ||
    "Unknown";
  const phone =
    clean(guest?.phone) || clean(shipping?.phone) || clean(user?.phone) || clean(order.customerPhone) || null;
  return { name, email, phone, isGuest: !user && !!guest?.email };
}

// Attach flat customer fields the admin UI consumes, without removing the
// original userId/guestContact payload.
function withCustomerFields(order) {
  const { name, email, phone, isGuest } = getOrderCustomer(order);
  return { ...order, customerName: name, customerEmail: email, customerPhone: phone, isGuest };
}

module.exports = { getOrderCustomer, withCustomerFields };
