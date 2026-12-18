import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  Ban,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  FileCheck,
  Info,
  Loader2,
  MapPin,
  Phone,
  Plus,
  Search,
  ShieldCheck,
  TestTube2,
  Trash2,
} from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { toast } from "sonner";
import {
  EMAIL_RE,
  KIND_LABELS,
  MAX_ADDRESS_CHARS,
  MAX_DAYS_AHEAD,
  RETRYABLE_CODES,
  STATUS_TONE_CLASSES,
  ThyrocareError,
  addressChars,
  chargeLabel,
  dedupeSlots,
  formatClock,
  formatDateLabel,
  formatRupees,
  formatTimelineTime,
  formatWallClock,
  getStatusDisplay,
  isPatientComplete,
  istDate,
  itemKey,
  nationalPhone,
  newRequestId,
  orderPatientNames,
  parseFailure,
  type AgeType,
  type CatalogKind,
  type PatientForm,
  type ThyrocareCatalogItem,
  type ThyrocareOrderRow,
  type ThyrocareSlot,
  usableEmail,
  PLACEHOLDER_EMAIL_SUFFIX,
} from "./thyrocareLabHelpers";

/**
 * Calls the thyrocare-health edge function and returns its data, or throws a ThyrocareError carrying the backend's
 * user-safe message, error code and (for slot / price conflicts) the fresh slots or amount.
 */
async function callThyrocare(body: Record<string, unknown>, fallbackMessage: string): Promise<any> {
  const { data, error } = await supabase.functions.invoke("thyrocare-health", { body });
  if (error) {
    let payload: unknown = null;
    try {
      const context = (error as { context?: { json?: () => Promise<unknown> } }).context;
      if (context && typeof context.json === "function") payload = await context.json();
    } catch {
      // Non-JSON body or a network failure: fall back to the generic message.
    }
    const failure = parseFailure(payload, fallbackMessage);
    throw new ThyrocareError(failure.message, failure.code, failure.availableSlots, failure.netPayable);
  }
  if (data && (data.success === false || typeof data.error === "string")) {
    const failure = parseFailure(data, fallbackMessage);
    throw new ThyrocareError(failure.message, failure.code, failure.availableSlots, failure.netPayable);
  }
  return data;
}

const errorMessage = (e: unknown, fallback: string) => (e instanceof ThyrocareError ? e.message : fallback);

const newPatient = (): PatientForm => ({ key: newRequestId(), name: "", age: "", ageType: "YEAR", gender: "" });

const selectClass = "h-9 rounded-md border border-input bg-background px-2 text-sm";

type PinState =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "ok"; city: string | null; region: string | null }
  | { state: "unserviceable" }
  | { state: "error"; message: string };

interface Reason {
  key: string;
  label: string;
}

interface OrderDetails {
  available: boolean;
  message?: string;
  status?: string;
  status_label?: string | null;
  status_message?: string | null;
  appointment?: { date: string | null; start_time: string | null; end_time: string | null };
  otp?: string | null;
  phlebo?: { name: string | null; contact_number: string | null } | null;
  can_cancel?: boolean;
  can_reschedule?: boolean;
  timeline?: { status: string | null; label: string | null; timestamp: string | null; is_completed: boolean; is_current: boolean; is_sub_status: boolean }[];
  payment?: { pay_type: string | null; paid_amount: number | null; unpaid_amount: number | null };
  patients?: { lead_id: string | null; name: string | null; is_report_available: boolean; report_type: string | null }[];
}

interface DetailsState {
  loading: boolean;
  data?: OrderDetails;
  error?: string;
}

export const ThyrocareLabTests: React.FC = () => {
  const { session } = useAuth();
  const userId = session?.user?.id;
  const [activeTab, setActiveTab] = useState<"book" | "orders">("book");

  // ---------------------------------------------------------------- catalogue
  const [catalogue, setCatalogue] = useState<ThyrocareCatalogItem[]>([]);
  const [catalogueLoading, setCatalogueLoading] = useState(true);
  const [catalogueError, setCatalogueError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [kindFilter, setKindFilter] = useState<"all" | CatalogKind>("all");
  const [selected, setSelected] = useState<ThyrocareCatalogItem[]>([]);
  const [info, setInfo] = useState<{ item: ThyrocareCatalogItem; groups: { group: string; tests: string[] }[] | null; error?: string } | null>(null);

  const loadCatalogue = useCallback(async () => {
    setCatalogueLoading(true);
    setCatalogueError(null);
    try {
      const data = await callThyrocare({ action: "catalog" }, "We couldn't load the test list. Please try again.");
      setCatalogue(Array.isArray(data?.items) ? data.items : []);
    } catch (e) {
      setCatalogueError(errorMessage(e, "We couldn't load the test list. Please try again."));
    } finally {
      setCatalogueLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCatalogue();
  }, [loadCatalogue]);

  const toggleTest = (item: ThyrocareCatalogItem) =>
    setSelected((prev) => (prev.some((x) => itemKey(x) === itemKey(item)) ? prev.filter((x) => itemKey(x) !== itemKey(item)) : [...prev, item]));

  const filteredCatalogue = useMemo(() => {
    const q = search.trim().toLowerCase();
    return catalogue.filter(
      (item) =>
        (kindFilter === "all" || item.kind === kindFilter) &&
        (!q || item.name.toLowerCase().includes(q) || item.aliases.some((a) => a.toLowerCase().includes(q))),
    );
  }, [catalogue, search, kindFilter]);

  const openInfo = async (item: ThyrocareCatalogItem) => {
    setInfo({ item, groups: null });
    try {
      const data = await callThyrocare({ action: "catalog-item", id: item.id, type: item.type }, "We couldn't load the details.");
      setInfo({ item, groups: data?.item?.groups ?? [] });
    } catch (e) {
      setInfo({ item, groups: [], error: errorMessage(e, "We couldn't load the details.") });
    }
  };

  // ---------------------------------------------------------------- patients and contact
  const [patients, setPatients] = useState<PatientForm[]>([newPatient()]);
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState(usableEmail(session?.user?.email));
  const [notes, setNotes] = useState("");

  const updatePatient = (key: string, patch: Partial<PatientForm>) =>
    setPatients((prev) => prev.map((p) => (p.key === key ? { ...p, ...patch } : p)));

  // The session can arrive after the first render. Fill the email once, only with a real address, never over typing.
  useEffect(() => {
    const real = usableEmail(session?.user?.email);
    if (real) setEmail((prev) => prev || real);
  }, [session?.user?.email]);

  // Prefill the first patient and the contact details from the profile (same source as the Orange page).
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    (async () => {
      const { data: profile } = await supabase.from("profiles").select("full_name, phone, date_of_birth, gender").eq("id", userId).maybeSingle();
      if (cancelled || !profile) return;
      setPatients((prev) => {
        const [first, ...rest] = prev;
        if (!first || first.name || first.age || first.gender) return prev;
        const birthYear = profile.date_of_birth ? new Date(profile.date_of_birth).getFullYear() : 0;
        const gender = (profile.gender ?? "").toUpperCase();
        return [
          {
            ...first,
            name: profile.full_name ?? "",
            age: birthYear > 1900 ? String(Math.max(1, new Date().getFullYear() - birthYear)) : "",
            gender: gender === "MALE" || gender === "FEMALE" ? gender : "",
          },
          ...rest,
        ];
      });
      if (profile.phone) setPhone((p) => p || nationalPhone(profile.phone));
    })();
    return () => {
      cancelled = true;
    };
  }, [userId]);

  // ---------------------------------------------------------------- address and serviceability
  const [pincode, setPincode] = useState("");
  const [houseNo, setHouseNo] = useState("");
  const [street, setStreet] = useState("");
  const [line1, setLine1] = useState("");
  const [line2, setLine2] = useState("");
  const [landmark, setLandmark] = useState("");
  const [city, setCity] = useState("");
  const [region, setRegion] = useState("");
  const [pin, setPin] = useState<PinState>({ state: "idle" });
  const pinToken = useRef(0);

  useEffect(() => {
    if (!/^\d{6}$/.test(pincode)) {
      pinToken.current++;
      setPin({ state: "idle" });
      return;
    }
    const token = ++pinToken.current;
    setPin({ state: "checking" });
    const timer = setTimeout(async () => {
      try {
        const data = await callThyrocare({ action: "serviceability", pincode }, "We couldn't check this pincode right now.");
        if (token !== pinToken.current) return;
        if (data.serviceable) {
          setPin({ state: "ok", city: data.city ?? null, region: data.state ?? null });
          // Only fill what's empty, so anything the customer typed is never overwritten.
          if (data.city) setCity((c) => c || data.city);
          if (data.state) setRegion((r) => r || data.state);
        } else {
          setPin({ state: "unserviceable" });
        }
      } catch (e) {
        if (token === pinToken.current) setPin({ state: "error", message: errorMessage(e, "We couldn't check this pincode right now.") });
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [pincode]);

  const addressLength = addressChars([houseNo, street, line1, line2, landmark, city, region, "India", pincode]);

  // ---------------------------------------------------------------- slots
  const [date, setDate] = useState(() => istDate(1));
  const [slots, setSlots] = useState<ThyrocareSlot[]>([]);
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [slotsError, setSlotsError] = useState<string | null>(null);
  const [selectedSlot, setSelectedSlot] = useState<string | null>(null);
  const slotsToken = useRef(0);

  const selectedSig = selected.map(itemKey).sort().join(",");
  const patientsSig = useMemo(() => JSON.stringify(patients.map((p) => [p.name.trim(), p.age, p.ageType, p.gender])), [patients]);
  const allPatientsValid = patients.every(isPatientComplete);
  const pincodeOk = pin.state === "ok";
  const dateValid = date >= istDate(0) && date <= istDate(MAX_DAYS_AHEAD);

  const buildPatients = () =>
    patients.map((p) => ({
      name: p.name.trim(),
      gender: p.gender,
      age: Number(p.age),
      age_type: p.ageType,
      items: selected.map((i) => ({ id: i.id, type: i.type })),
    }));

  useEffect(() => {
    if (!selected.length || !allPatientsValid || !pincodeOk || !dateValid) {
      slotsToken.current++;
      setSlots([]);
      setSelectedSlot(null);
      setSlotsLoading(false);
      setSlotsError(null);
      return;
    }
    const token = ++slotsToken.current;
    setSlotsLoading(true);
    setSlotsError(null);
    const timer = setTimeout(async () => {
      try {
        const data = await callThyrocare(
          { action: "slots", appointment_date: date, pincode, patients: buildPatients() },
          "We couldn't load time slots. Please try again.",
        );
        if (token !== slotsToken.current) return;
        const list: ThyrocareSlot[] = Array.isArray(data?.slots) ? data.slots : [];
        setSlots(list);
        setSelectedSlot((cur) => (cur && list.some((s) => s.start_time === cur) ? cur : null));
      } catch (e) {
        if (token !== slotsToken.current) return;
        setSlots([]);
        setSelectedSlot(null);
        setSlotsError(errorMessage(e, "We couldn't load time slots. Please try again."));
      } finally {
        if (token === slotsToken.current) setSlotsLoading(false);
      }
    }, 400);
    return () => clearTimeout(timer);
    // buildPatients reads current state that the signatures below already cover.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSig, patientsSig, pincodeOk, pincode, date]);

  const slotChips = useMemo(() => dedupeSlots(slots), [slots]);

  // ---------------------------------------------------------------- price (Thyrocare's own cart calculation)
  const [cart, setCart] = useState<any | null>(null);
  const [cartLoading, setCartLoading] = useState(false);
  const [cartError, setCartError] = useState<string | null>(null);
  const cartToken = useRef(0);

  useEffect(() => {
    if (!selected.length || !allPatientsValid) {
      cartToken.current++;
      setCart(null);
      setCartError(null);
      setCartLoading(false);
      return;
    }
    const token = ++cartToken.current;
    setCartLoading(true);
    setCartError(null);
    const timer = setTimeout(async () => {
      try {
        const data = await callThyrocare({ action: "cart", patients: buildPatients() }, "We couldn't calculate the price. Please try again.");
        if (token === cartToken.current) setCart(data);
      } catch (e) {
        if (token !== cartToken.current) return;
        setCart(null);
        setCartError(errorMessage(e, "We couldn't calculate the price. Please try again."));
      } finally {
        if (token === cartToken.current) setCartLoading(false);
      }
    }, 500);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSig, patientsSig]);

  const estimate = selected.reduce((sum, i) => sum + i.selling_price, 0) * patients.length;

  // ---------------------------------------------------------------- submit
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [booked, setBooked] = useState<{ orderNo: string | null; when: string; warning?: string; patientCount: number } | null>(null);
  // One request id per distinct checkout. A retry of the SAME inputs reuses it, so the backend can never book twice;
  // changing anything produces a new id.
  const requestRef = useRef<{ sig: string; id: string } | null>(null);

  const phoneOk = phone.length === 10;
  const emailOk = EMAIL_RE.test(email.trim()) && !email.trim().toLowerCase().endsWith(PLACEHOLDER_EMAIL_SUFFIX);
  const addressOk = !!(street.trim() && line1.trim() && line2.trim() && city.trim() && region.trim()) && addressLength <= MAX_ADDRESS_CHARS;
  const chosenSlot = slotChips.find((s) => s.start_time === selectedSlot) ?? null;
  const canSubmit =
    !submitting && selected.length > 0 && allPatientsValid && phoneOk && emailOk && addressOk && pincodeOk && !!chosenSlot && !!cart && !cartLoading;

  const handleBook = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit || !chosenSlot || !cart) return;
    setSubmitting(true);
    setSubmitError(null);

    const sig = JSON.stringify([selectedSig, patientsSig, phone, email.trim(), houseNo, street, line1, line2, landmark, city, region, pincode, date, chosenSlot.start_time, cart.net_payable, notes]);
    if (!requestRef.current || requestRef.current.sig !== sig) requestRef.current = { sig, id: newRequestId() };

    try {
      const data = await callThyrocare(
        {
          action: "create-order",
          client_request_id: requestRef.current.id,
          expected_net_payable: cart.net_payable,
          address: {
            house_no: houseNo.trim(),
            street: street.trim(),
            address_line1: line1.trim(),
            address_line2: line2.trim(),
            landmark: landmark.trim(),
            city: city.trim(),
            state: region.trim(),
            country: "India",
            pincode,
          },
          contact_number: phone,
          email: email.trim(),
          appointment: { date, start_time: chosenSlot.start_time },
          patients: buildPatients(),
          notes: notes.trim() || undefined,
        },
        "We couldn't complete your booking. Please try again.",
      );
      setBooked({
        orderNo: data?.order_no ?? null,
        when: `${formatDateLabel(date)} at ${formatClock(chosenSlot.start_time)}`,
        warning: data?.warning,
        patientCount: patients.length,
      });
      requestRef.current = null;
      setSelected([]);
      setSelectedSlot(null);
      setCart(null);
    } catch (err) {
      if (err instanceof ThyrocareError) {
        if (err.code === "price_changed" && err.netPayable !== null) {
          setCart((c: any) => (c ? { ...c, net_payable: err.netPayable } : c));
        }
        if (err.code === "slot_unavailable") {
          setSlots(err.availableSlots);
          setSelectedSlot(null);
        }
        setSubmitError(RETRYABLE_CODES.has(err.code) ? `${err.message} It's safe to try again.` : err.message);
      } else {
        setSubmitError("We couldn't complete your booking. Please try again.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  // ---------------------------------------------------------------- bookings tab
  const [orders, setOrders] = useState<ThyrocareOrderRow[]>([]);
  const [ordersLoading, setOrdersLoading] = useState(false);
  const [ordersError, setOrdersError] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, DetailsState>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const loadOrders = useCallback(
    async (silent = false) => {
      if (!userId) return;
      if (!silent) setOrdersLoading(true);
      setOrdersError(null);
      const { data, error } = await supabase
        .from("lab_orders" as any)
        .select("*")
        .eq("user_id", userId)
        .eq("provider", "thyrocare")
        .order("created_at", { ascending: false });
      if (error) {
        console.error("Failed to load Thyrocare bookings:", error);
        setOrdersError("We couldn't load your bookings. Please try again.");
      } else {
        setOrders(((data as any) || []) as ThyrocareOrderRow[]);
      }
      if (!silent) setOrdersLoading(false);
    },
    [userId],
  );

  useEffect(() => {
    if (activeTab === "orders") void loadOrders();
  }, [activeTab, loadOrders]);

  /** Live status from Thyrocare. Called when a booking is opened or refreshed, never on a timer. */
  const fetchDetails = async (orderNo: string) => {
    setDetails((d) => ({ ...d, [orderNo]: { ...d[orderNo], loading: true, error: undefined } }));
    try {
      const data = (await callThyrocare({ action: "order-details", order_no: orderNo }, "We couldn't load this booking right now.")) as OrderDetails;
      setDetails((d) => ({ ...d, [orderNo]: { loading: false, data } }));
      void loadOrders(true); // the backend also refreshed the saved status
    } catch (e) {
      setDetails((d) => ({ ...d, [orderNo]: { loading: false, error: errorMessage(e, "We couldn't load this booking right now.") } }));
    }
  };

  const toggleExpanded = (orderNo: string) => {
    const open = expanded.has(orderNo);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (open) next.delete(orderNo);
      else next.add(orderNo);
      return next;
    });
    if (!open && !details[orderNo]?.data) void fetchDetails(orderNo);
  };

  const [openingReport, setOpeningReport] = useState<string | null>(null);
  const openReport = async (orderNo: string, leadId: string) => {
    setOpeningReport(`${orderNo}|${leadId}`);
    // Open the tab now (inside the tap) so pop-up blockers allow it, then point it at the report when ready.
    const win = window.open("", "_blank");
    try {
      const data = await callThyrocare({ action: "report", order_no: orderNo, lead_id: leadId }, "We couldn't open your report right now.");
      if (win) win.location.href = data.url;
      else window.location.href = data.url;
    } catch (e) {
      win?.close();
      toast.error(errorMessage(e, "We couldn't open your report right now."));
    } finally {
      setOpeningReport(null);
    }
  };

  // ---- cancel
  const [cancelFor, setCancelFor] = useState<string | null>(null);
  const [cancelReasons, setCancelReasons] = useState<Reason[]>([]);
  const [cancelKey, setCancelKey] = useState("");
  const [cancelText, setCancelText] = useState("");
  const [cancelling, setCancelling] = useState(false);

  const openCancel = async (orderNo: string) => {
    setCancelFor(orderNo);
    setCancelKey("");
    setCancelText("");
    if (!cancelReasons.length) {
      try {
        const data = await callThyrocare({ action: "cancel-reasons" }, "We couldn't load the reasons.");
        setCancelReasons(data.reasons ?? []);
      } catch (e) {
        toast.error(errorMessage(e, "We couldn't load the reasons."));
        setCancelFor(null);
      }
    }
  };

  const confirmCancel = async () => {
    if (!cancelFor || !cancelKey) return;
    setCancelling(true);
    try {
      const data = await callThyrocare(
        { action: "cancel-order", order_no: cancelFor, reason_key: cancelKey, other_text: cancelText.trim() || undefined },
        "We couldn't cancel this booking. Please try again.",
      );
      toast.success(data?.message ?? "Your booking has been cancelled.");
      const orderNo = cancelFor;
      setCancelFor(null);
      await loadOrders(true);
      void fetchDetails(orderNo);
    } catch (e) {
      toast.error(errorMessage(e, "We couldn't cancel this booking. Please try again."));
    } finally {
      setCancelling(false);
    }
  };

  // ---- reschedule
  const [resFor, setResFor] = useState<string | null>(null);
  const [resReasons, setResReasons] = useState<Reason[]>([]);
  const [resKey, setResKey] = useState("");
  const [resText, setResText] = useState("");
  const [resDate, setResDate] = useState(() => istDate(1));
  const [resSlots, setResSlots] = useState<ThyrocareSlot[]>([]);
  const [resSlot, setResSlot] = useState<string | null>(null);
  const [resSlotsLoading, setResSlotsLoading] = useState(false);
  const [resSlotsError, setResSlotsError] = useState<string | null>(null);
  const [rescheduling, setRescheduling] = useState(false);
  const resToken = useRef(0);

  const openReschedule = async (orderNo: string) => {
    setResFor(orderNo);
    setResKey("");
    setResText("");
    setResSlot(null);
    setResDate(istDate(1));
    if (!resReasons.length) {
      try {
        const data = await callThyrocare({ action: "reschedule-reasons" }, "We couldn't load the reasons.");
        setResReasons(data.reasons ?? []);
      } catch (e) {
        toast.error(errorMessage(e, "We couldn't load the reasons."));
        setResFor(null);
      }
    }
  };

  useEffect(() => {
    if (!resFor) return;
    if (resDate < istDate(0) || resDate > istDate(MAX_DAYS_AHEAD)) {
      setResSlots([]);
      return;
    }
    const token = ++resToken.current;
    setResSlotsLoading(true);
    setResSlotsError(null);
    setResSlot(null);
    (async () => {
      try {
        const data = await callThyrocare({ action: "reschedule-slots", order_no: resFor, appointment_date: resDate }, "We couldn't load time slots.");
        if (token === resToken.current) setResSlots(Array.isArray(data?.slots) ? data.slots : []);
      } catch (e) {
        if (token !== resToken.current) return;
        setResSlots([]);
        setResSlotsError(errorMessage(e, "We couldn't load time slots."));
      } finally {
        if (token === resToken.current) setResSlotsLoading(false);
      }
    })();
  }, [resFor, resDate]);

  const confirmReschedule = async () => {
    if (!resFor || !resKey || !resSlot) return;
    setRescheduling(true);
    try {
      const data = await callThyrocare(
        { action: "reschedule-order", order_no: resFor, appointment_date: resDate, start_time: resSlot, reason_key: resKey, other_text: resText.trim() || undefined },
        "We couldn't reschedule this booking. Please try again.",
      );
      toast.success(data?.message ?? "Your appointment has been rescheduled.");
      const orderNo = resFor;
      setResFor(null);
      await loadOrders(true);
      void fetchDetails(orderNo);
    } catch (e) {
      if (e instanceof ThyrocareError && e.code === "slot_unavailable") {
        setResSlots(e.availableSlots);
        setResSlot(null);
      }
      toast.error(errorMessage(e, "We couldn't reschedule this booking. Please try again."));
    } finally {
      setRescheduling(false);
    }
  };

  const resChips = useMemo(() => dedupeSlots(resSlots), [resSlots]);

  // ======================================================================== render
  const unreadyReason = !selected.length
    ? "Choose at least one test."
    : !allPatientsValid
      ? "Complete every patient's name, age and gender."
      : !phoneOk
        ? "Enter a 10-digit mobile number."
        : !emailOk
          ? "Enter a valid email address."
          : !pincodeOk
            ? "Enter a serviceable pincode."
            : !addressOk
              ? addressLength > MAX_ADDRESS_CHARS
                ? "The address is too long. Please shorten it."
                : "Complete the address."
              : !chosenSlot
                ? "Choose a collection time."
                : cartLoading || !cart
                  ? "Calculating the price…"
                  : null;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="bg-gradient-to-r from-teal-500/10 via-cyan-500/10 to-teal-600/10 border border-teal-500/20 rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="w-12 h-12 rounded-xl bg-teal-500/20 text-teal-600 dark:text-teal-400 flex items-center justify-center shrink-0">
            <TestTube2 className="w-6 h-6" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-lg font-bold text-foreground">Thyrocare Tests</h2>
              <Badge variant="outline" className="text-[10px] bg-teal-500/10 text-teal-600 border-teal-500/30">
                Thyrocare
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground mt-0.5">Book blood and urine tests with sample collection at your doorstep.</p>
          </div>
        </div>
        <div className="flex items-center bg-muted/60 p-1 rounded-xl shrink-0 w-full sm:w-auto">
          {(["book", "orders"] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => {
                setActiveTab(tab);
                if (tab === "book") setBooked(null);
              }}
              className={`flex-1 sm:flex-initial px-4 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                activeTab === tab ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {tab === "book" ? "Book New Test" : "My Bookings & Reports"}
            </button>
          ))}
        </div>
      </div>

      {/* Success */}
      {booked && activeTab === "book" && (
        <Card className="border-green-500/30 bg-green-500/5">
          <CardContent className="pt-6 pb-6 text-center space-y-4">
            <div className="w-14 h-14 bg-green-500/20 text-green-600 rounded-full flex items-center justify-center mx-auto">
              <CheckCircle2 className="w-8 h-8" />
            </div>
            <div>
              <h3 className="text-lg font-bold text-foreground">Booking confirmed</h3>
              <p className="text-xs text-muted-foreground max-w-md mx-auto mt-1">
                Thyrocare will assign a technician for your collection. You can follow every step, and get your report, in My Bookings & Reports.
              </p>
            </div>
            <div className="bg-card border rounded-xl p-4 max-w-md mx-auto text-left text-xs space-y-2">
              {booked.orderNo && (
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Order number:</span>
                  <span className="font-semibold">{booked.orderNo}</span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-muted-foreground">Collection:</span>
                <span className="font-semibold">{booked.when}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">People:</span>
                <span className="font-semibold">{booked.patientCount}</span>
              </div>
            </div>
            {booked.warning && <p className="text-xs text-destructive max-w-md mx-auto">{booked.warning}</p>}
            <div className="flex justify-center gap-3 pt-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setBooked(null);
                  setActiveTab("orders");
                }}
              >
                View My Bookings
              </Button>
              <Button size="sm" className="bg-teal-600 hover:bg-teal-700 text-white" onClick={() => setBooked(null)}>
                Book Another Test
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* ============================ BOOK ============================ */}
      {activeTab === "book" && !booked && (
        <form onSubmit={handleBook} className="space-y-6">
          {/* 1. tests */}
          <Card>
            <CardContent className="pt-5 pb-5 space-y-4">
              <StepTitle n={1} title="Choose tests" subtitle="Everyone in one booking gets the same tests." right={<Badge variant="secondary" className="text-xs">{selected.length} selected</Badge>} />

              <div className="relative">
                <Search className="w-4 h-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2" />
                <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search tests, packages or offers" className="pl-9" aria-label="Search tests" />
              </div>
              <div className="flex gap-2 flex-wrap">
                {(["all", "test", "package", "offer"] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setKindFilter(k)}
                    className={`px-3 py-1 rounded-full text-xs border transition-colors ${
                      kindFilter === k ? "bg-teal-600 text-white border-teal-600" : "border-border text-muted-foreground hover:border-teal-500/50"
                    }`}
                  >
                    {k === "all" ? "All" : k === "test" ? "Tests" : k === "package" ? "Packages" : "Offers"}
                  </button>
                ))}
              </div>

              {catalogueLoading ? (
                <div className="py-8 text-center text-xs text-muted-foreground">
                  <Loader2 className="w-5 h-5 animate-spin text-teal-600 mx-auto mb-2" />
                  Loading tests…
                </div>
              ) : catalogueError ? (
                <div className="py-6 text-center space-y-2">
                  <p className="text-xs text-destructive">{catalogueError}</p>
                  <Button type="button" variant="outline" size="sm" onClick={() => void loadCatalogue()}>
                    Try again
                  </Button>
                </div>
              ) : filteredCatalogue.length === 0 ? (
                <p className="py-6 text-center text-xs text-muted-foreground">No tests match your search.</p>
              ) : (
                <div className="max-h-80 overflow-y-auto space-y-2 pr-1">
                  {filteredCatalogue.slice(0, 80).map((item) => {
                    const isSelected = selected.some((x) => itemKey(x) === itemKey(item));
                    return (
                      <div
                        key={itemKey(item)}
                        className={`p-3 rounded-xl border transition-all flex items-start justify-between gap-3 ${
                          isSelected ? "border-teal-500 bg-teal-500/10" : "border-border/60 bg-card hover:border-teal-500/40"
                        }`}
                      >
                        <button type="button" onClick={() => toggleTest(item)} className="space-y-1 min-w-0 text-left flex-1" aria-pressed={isSelected}>
                          <span className="block text-xs font-bold text-foreground">{item.name}</span>
                          <span className="block text-[10px] text-muted-foreground">
                            {KIND_LABELS[item.kind]}
                            {item.no_of_tests ? ` · ${item.no_of_tests} tests` : ""}
                            {item.is_fasting_required ? " · Fasting needed" : ""}
                          </span>
                          <span className="block text-xs font-semibold text-teal-600">
                            {formatRupees(item.selling_price)}
                            {item.mrp && item.mrp > item.selling_price && (
                              <span className="ml-2 text-[10px] font-normal text-muted-foreground line-through">{formatRupees(item.mrp)}</span>
                            )}
                          </span>
                        </button>
                        <div className="flex flex-col items-end gap-2 shrink-0">
                          <span className={`w-5 h-5 rounded-md border flex items-center justify-center ${isSelected ? "bg-teal-600 border-teal-600 text-white" : "border-muted-foreground/30"}`}>
                            {isSelected && <CheckCircle2 className="w-3.5 h-3.5" />}
                          </span>
                          {item.kind !== "test" && (
                            <button type="button" onClick={() => void openInfo(item)} className="text-[10px] text-teal-600 flex items-center gap-1 hover:underline">
                              <Info className="w-3 h-3" /> What's included
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                  {filteredCatalogue.length > 80 && (
                    <p className="text-[11px] text-center text-muted-foreground py-1">Showing the first 80. Search to narrow it down.</p>
                  )}
                </div>
              )}

              {selected.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {selected.map((item) => (
                    <Badge key={itemKey(item)} variant="secondary" className="text-[10px] gap-1 pr-1">
                      {item.name}
                      <button type="button" onClick={() => toggleTest(item)} aria-label={`Remove ${item.name}`} className="ml-1 rounded hover:bg-background/60 px-1">
                        ×
                      </button>
                    </Badge>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          {/* 2. patients */}
          <Card>
            <CardContent className="pt-5 pb-5 space-y-4">
              <StepTitle n={2} title="Who is the test for?" subtitle="Add up to 10 people. Each needs a name, age and gender." />
              {patients.map((p, idx) => (
                <div key={p.key} className="space-y-3 rounded-xl border border-border/60 p-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-foreground">{idx === 0 ? "Patient 1 (you)" : `Patient ${idx + 1}`}</span>
                    {idx > 0 && (
                      <button type="button" onClick={() => setPatients((prev) => prev.filter((x) => x.key !== p.key))} className="text-xs text-destructive flex items-center gap-1 hover:underline">
                        <Trash2 className="w-3 h-3" /> Remove
                      </button>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`name-${p.key}`} className="text-xs">Full name</Label>
                    <Input id={`name-${p.key}`} value={p.name} onChange={(e) => updatePatient(p.key, { name: e.target.value })} placeholder="As on ID" maxLength={100} />
                  </div>
                  <div className="flex flex-wrap gap-3 items-end">
                    <div className="space-y-1.5">
                      <Label htmlFor={`age-${p.key}`} className="text-xs">Age</Label>
                      <div className="flex gap-2">
                        <Input id={`age-${p.key}`} inputMode="numeric" value={p.age} onChange={(e) => updatePatient(p.key, { age: e.target.value.replace(/\D/g, "").slice(0, 3) })} className="w-20" />
                        <select value={p.ageType} onChange={(e) => updatePatient(p.key, { ageType: e.target.value as AgeType })} className={selectClass} aria-label="Age unit">
                          <option value="YEAR">years</option>
                          <option value="MONTH">months</option>
                          <option value="DAY">days</option>
                        </select>
                      </div>
                    </div>
                    <div className="space-y-1.5">
                      <Label className="text-xs">Gender</Label>
                      <div className="flex gap-2">
                        {(["MALE", "FEMALE"] as const).map((g) => (
                          <button
                            key={g}
                            type="button"
                            onClick={() => updatePatient(p.key, { gender: g })}
                            aria-pressed={p.gender === g}
                            className={`px-3 h-9 rounded-md text-xs border transition-colors ${p.gender === g ? "bg-teal-600 text-white border-teal-600" : "border-border text-muted-foreground hover:border-teal-500/50"}`}
                          >
                            {g === "MALE" ? "Male" : "Female"}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              ))}
              {patients.length < 10 && (
                <Button type="button" variant="outline" size="sm" className="gap-1.5 text-xs" onClick={() => setPatients((prev) => [...prev, newPatient()])}>
                  <Plus className="w-3.5 h-3.5" /> Add another person
                </Button>
              )}
            </CardContent>
          </Card>

          {/* 3. contact and address */}
          <Card>
            <CardContent className="pt-5 pb-5 space-y-4">
              <StepTitle n={3} title="Contact and collection address" subtitle="Where should the technician come?" />
              <div className="grid sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="tc-phone" className="text-xs">Mobile number</Label>
                  <Input id="tc-phone" inputMode="numeric" value={phone} onChange={(e) => setPhone(nationalPhone(e.target.value))} placeholder="10-digit number" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="tc-email" className="text-xs">Email</Label>
                  <Input id="tc-email" name="thyrocare-contact-email" type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
                  {email.trim().toLowerCase().endsWith(PLACEHOLDER_EMAIL_SUFFIX) ? (
                    <p className="text-[11px] text-destructive">Please enter your real email address.</p>
                  ) : (
                    <p className="text-[11px] text-muted-foreground">Report and booking updates are sent here.</p>
                  )}
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="tc-pin" className="text-xs">Pincode</Label>
                <Input id="tc-pin" inputMode="numeric" value={pincode} onChange={(e) => setPincode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="6-digit pincode" className="max-w-[200px]" />
                {pin.state === "checking" && <p className="text-[11px] text-muted-foreground flex items-center gap-1"><Loader2 className="w-3 h-3 animate-spin" /> Checking…</p>}
                {pin.state === "ok" && <p className="text-[11px] text-green-600 flex items-center gap-1"><ShieldCheck className="w-3 h-3" /> Home collection is available here.</p>}
                {pin.state === "unserviceable" && <p className="text-[11px] text-destructive">Home collection isn't available at this pincode yet.</p>}
                {pin.state === "error" && <p className="text-[11px] text-destructive">{pin.message}</p>}
              </div>

              <div className="grid sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="tc-house" className="text-xs">House / flat no. <span className="text-muted-foreground">(optional)</span></Label>
                  <Input id="tc-house" value={houseNo} onChange={(e) => setHouseNo(e.target.value)} maxLength={100} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="tc-street" className="text-xs">Street</Label>
                  <Input id="tc-street" value={street} onChange={(e) => setStreet(e.target.value)} maxLength={100} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="tc-l1" className="text-xs">Address line 1</Label>
                  <Input id="tc-l1" value={line1} onChange={(e) => setLine1(e.target.value)} placeholder="Building / society" maxLength={100} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="tc-l2" className="text-xs">Area / locality</Label>
                  <Input id="tc-l2" value={line2} onChange={(e) => setLine2(e.target.value)} maxLength={100} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="tc-landmark" className="text-xs">Landmark <span className="text-muted-foreground">(optional)</span></Label>
                  <Input id="tc-landmark" value={landmark} onChange={(e) => setLandmark(e.target.value)} maxLength={100} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="tc-city" className="text-xs">City</Label>
                  <Input id="tc-city" value={city} onChange={(e) => setCity(e.target.value)} maxLength={100} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="tc-state" className="text-xs">State</Label>
                  <Input id="tc-state" value={region} onChange={(e) => setRegion(e.target.value)} maxLength={100} />
                </div>
              </div>
              {addressLength > MAX_ADDRESS_CHARS - 25 && (
                <p className={`text-[11px] ${addressLength > MAX_ADDRESS_CHARS ? "text-destructive" : "text-muted-foreground"}`}>
                  Address length: {addressLength} of {MAX_ADDRESS_CHARS} characters.
                </p>
              )}
              <div className="space-y-1.5">
                <Label htmlFor="tc-notes" className="text-xs">Note for the technician <span className="text-muted-foreground">(optional)</span></Label>
                <Input id="tc-notes" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={250} placeholder="Gate code, floor, best entrance…" />
              </div>
            </CardContent>
          </Card>

          {/* 4. date and slot */}
          <Card>
            <CardContent className="pt-5 pb-5 space-y-4">
              <StepTitle n={4} title="Pick a date and time" subtitle={`Collection is available from today up to ${MAX_DAYS_AHEAD} days ahead.`} />
              <div className="space-y-1.5">
                <Label htmlFor="tc-date" className="text-xs">Date</Label>
                <Input id="tc-date" type="date" value={date} min={istDate(0)} max={istDate(MAX_DAYS_AHEAD)} onChange={(e) => setDate(e.target.value)} className="max-w-[200px]" />
              </div>

              {!selected.length || !allPatientsValid || !pincodeOk ? (
                <p className="text-xs text-muted-foreground">Choose tests, complete the patient details and enter a serviceable pincode to see time slots.</p>
              ) : !dateValid ? (
                <p className="text-xs text-destructive">Please choose a date within the next {MAX_DAYS_AHEAD} days.</p>
              ) : slotsLoading ? (
                <p className="text-xs text-muted-foreground flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin text-teal-600" /> Finding available times…</p>
              ) : slotsError ? (
                <p className="text-xs text-destructive">{slotsError}</p>
              ) : slotChips.length === 0 ? (
                <p className="text-xs text-muted-foreground">No time slots are available on this date. Try another day.</p>
              ) : (
                <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
                  {slotChips.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => setSelectedSlot(s.start_time)}
                      aria-pressed={selectedSlot === s.start_time}
                      className={`py-2 rounded-lg border text-xs font-medium transition-colors ${
                        selectedSlot === s.start_time ? "bg-teal-600 text-white border-teal-600" : "border-border hover:border-teal-500/50 text-foreground"
                      }`}
                    >
                      {formatClock(s.start_time)}
                    </button>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          {/* 5. price and confirm */}
          <Card>
            <CardContent className="pt-5 pb-5 space-y-4">
              <StepTitle n={5} title="Review and confirm" />
              {!selected.length ? (
                <p className="text-xs text-muted-foreground">Your price will appear here once you choose tests.</p>
              ) : !allPatientsValid ? (
                <p className="text-xs text-muted-foreground">
                  Estimated {formatRupees(estimate)} for {patients.length} {patients.length === 1 ? "person" : "people"}. Complete the patient details for the exact price.
                </p>
              ) : cartLoading ? (
                <p className="text-xs text-muted-foreground flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin text-teal-600" /> Calculating your price…</p>
              ) : cartError ? (
                <p className="text-xs text-destructive">{cartError}</p>
              ) : cart ? (
                <div className="space-y-2 text-xs">
                  {selected.map((item) => (
                    <div key={itemKey(item)} className="flex justify-between gap-3">
                      <span className="text-muted-foreground">{item.name}{patients.length > 1 ? ` × ${patients.length}` : ""}</span>
                      <span>{formatRupees(item.selling_price * patients.length)}</span>
                    </div>
                  ))}
                  {(cart.charges ?? [])
                    .filter((c: any) => c.type !== "TESTING_CHARGES" && c.amount)
                    .map((c: any, i: number) => (
                      <div key={`${c.type}-${i}`} className="flex justify-between gap-3">
                        <span className="text-muted-foreground">{chargeLabel(c.type, c.label)}</span>
                        <span>{formatRupees(c.amount)}</span>
                      </div>
                    ))}
                  {(cart.discounts ?? []).map((d: any, i: number) => (
                    <div key={`${d.type}-${i}`} className="flex justify-between gap-3 text-green-600">
                      <span>Discount</span>
                      <span>−{formatRupees(d.amount)}</span>
                    </div>
                  ))}
                  <div className="flex justify-between pt-2 border-t text-sm font-bold text-foreground">
                    <span>Total payable</span>
                    <span>{formatRupees(cart.net_payable)}</span>
                  </div>
                  {cart.pay_type === "POSTPAID" && <p className="text-[11px] text-muted-foreground">You pay after your sample has been collected.</p>}
                </div>
              ) : null}

              {chosenSlot && (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <CalendarClock className="w-4 h-4 text-teal-600" /> {formatDateLabel(date)} at {formatClock(chosenSlot.start_time)}
                </div>
              )}

              {submitError && <p className="text-xs text-destructive" role="alert">{submitError}</p>}
              {!canSubmit && !submitting && unreadyReason && <p className="text-[11px] text-muted-foreground">{unreadyReason}</p>}

              <Button type="submit" disabled={!canSubmit} className="w-full bg-teal-600 hover:bg-teal-700 text-white">
                {submitting ? <><Loader2 className="w-4 h-4 animate-spin mr-2" /> Booking…</> : "Confirm booking"}
              </Button>
            </CardContent>
          </Card>
        </form>
      )}

      {/* ============================ ORDERS ============================ */}
      {activeTab === "orders" && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-foreground">Bookings & Reports</h3>
            <Button variant="outline" size="sm" onClick={() => void loadOrders()} disabled={ordersLoading} className="text-xs h-8">
              {ordersLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "Refresh"}
            </Button>
          </div>

          {ordersError ? (
            <p className="text-xs text-destructive">{ordersError}</p>
          ) : ordersLoading && !orders.length ? (
            <div className="py-12 text-center text-xs text-muted-foreground">
              <Loader2 className="w-5 h-5 animate-spin text-teal-600 mx-auto mb-2" />
              Loading your bookings…
            </div>
          ) : orders.length === 0 ? (
            <Card>
              <CardContent className="py-10 text-center space-y-3">
                <FileCheck className="w-10 h-10 text-muted-foreground/40 mx-auto" />
                <div className="text-xs text-muted-foreground">You haven't booked a Thyrocare test yet.</div>
                <Button size="sm" onClick={() => setActiveTab("book")} className="bg-teal-600 hover:bg-teal-700 text-white text-xs">
                  Book Your First Test
                </Button>
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-3">
              {orders.map((ord) => {
                const orderNo = ord.provider_order_id ?? "";
                const display = getStatusDisplay(ord);
                const open = expanded.has(orderNo);
                const ds = details[orderNo];
                const d = ds?.data;
                return (
                  <Card key={ord.id} className="overflow-hidden">
                    <CardContent className="p-4 sm:p-5 space-y-3">
                      <div className="space-y-1.5">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-bold text-sm text-foreground">{orderPatientNames(ord)}</span>
                          <Badge variant="outline" className={`text-[10px] ${STATUS_TONE_CLASSES[display.tone]}`}>{display.label}</Badge>
                          {orderNo && <span className="text-[10px] text-muted-foreground">Order: {orderNo}</span>}
                        </div>
                        <div className="text-xs text-muted-foreground flex flex-wrap gap-x-4 gap-y-1">
                          <span className="flex items-center gap-1"><CalendarClock className="w-3.5 h-3.5" /> {formatWallClock(ord.slot_datetime)}</span>
                          <span className="flex items-center gap-1"><MapPin className="w-3.5 h-3.5" /> {ord.address}</span>
                        </div>
                        <div className="flex flex-wrap gap-1 pt-1">
                          {(ord.tests ?? []).map((t, i) => (
                            <Badge key={i} variant="secondary" className="text-[10px]">{t.name ?? "Test"}</Badge>
                          ))}
                        </div>
                      </div>

                      {orderNo && (
                        <Button type="button" variant="outline" size="sm" className="text-xs h-8 gap-1.5" onClick={() => toggleExpanded(orderNo)}>
                          {open ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                          {open ? "Hide details" : "Track booking"}
                        </Button>
                      )}

                      {open && (
                        <div className="rounded-xl border border-border/60 bg-muted/30 p-3 space-y-3 text-xs">
                          {ds?.loading && !d ? (
                            <p className="text-muted-foreground flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin text-teal-600" /> Getting the latest status…</p>
                          ) : ds?.error ? (
                            <p className="text-destructive">{ds.error}</p>
                          ) : d && !d.available ? (
                            <p className="text-muted-foreground">{d.message}</p>
                          ) : d ? (
                            <>
                              {d.status_message && <p className="text-foreground font-medium">{d.status_message}</p>}

                              {d.otp && (
                                <div className="rounded-lg bg-teal-500/10 border border-teal-500/30 p-3 text-center">
                                  <div className="text-[10px] text-muted-foreground">Share this code with the technician to start collection</div>
                                  <div className="text-xl font-bold tracking-widest text-teal-700 dark:text-teal-400">{d.otp}</div>
                                </div>
                              )}

                              {d.phlebo?.name && (
                                <div className="flex items-center justify-between gap-3">
                                  <span className="text-foreground">Technician: <strong>{d.phlebo.name}</strong></span>
                                  {d.phlebo.contact_number && (
                                    <a href={`tel:${d.phlebo.contact_number}`} className="inline-flex items-center gap-1 text-teal-600 hover:underline">
                                      <Phone className="w-3.5 h-3.5" /> Call
                                    </a>
                                  )}
                                </div>
                              )}

                              {(d.timeline ?? []).length > 0 && (
                                <ol className="space-y-1.5 border-l border-border pl-3">
                                  {(d.timeline ?? []).map((t, i) => (
                                    <li key={i} className="relative">
                                      <span className={`absolute -left-[17px] top-1 w-2 h-2 rounded-full ${t.is_current ? "bg-teal-600" : t.is_completed ? "bg-green-500" : "bg-muted-foreground/40"}`} />
                                      <span className={t.is_current ? "font-semibold text-foreground" : "text-muted-foreground"}>{t.label}</span>
                                      <span className="text-[10px] text-muted-foreground ml-2">{formatTimelineTime(t.timestamp)}</span>
                                    </li>
                                  ))}
                                </ol>
                              )}

                              {(d.patients ?? []).some((p) => p.is_report_available && p.lead_id) && (
                                <div className="space-y-2">
                                  {(d.patients ?? []).filter((p) => p.is_report_available && p.lead_id).map((p) => (
                                    <Button
                                      key={p.lead_id}
                                      type="button"
                                      size="sm"
                                      disabled={openingReport === `${orderNo}|${p.lead_id}`}
                                      onClick={() => void openReport(orderNo, p.lead_id as string)}
                                      className="bg-green-600 hover:bg-green-700 text-white gap-1.5 text-xs h-8 mr-2"
                                    >
                                      {openingReport === `${orderNo}|${p.lead_id}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                                      {p.report_type?.toUpperCase() === "PARTIAL" ? "Partial report" : "Report"}{(d.patients ?? []).length > 1 && p.name ? `: ${p.name}` : ""}
                                    </Button>
                                  ))}
                                </div>
                              )}

                              <div className="flex flex-wrap items-center gap-2 pt-1">
                                <Button type="button" variant="outline" size="sm" className="text-xs h-8" disabled={ds?.loading} onClick={() => void fetchDetails(orderNo)}>
                                  {ds?.loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "Refresh status"}
                                </Button>
                                {d.can_reschedule && (
                                  <Button type="button" variant="outline" size="sm" className="text-xs h-8 gap-1.5" onClick={() => void openReschedule(orderNo)}>
                                    <CalendarClock className="w-3.5 h-3.5" /> Reschedule
                                  </Button>
                                )}
                                {d.can_cancel && (
                                  <Button type="button" variant="outline" size="sm" className="text-xs h-8 gap-1.5 text-destructive border-destructive/30 hover:bg-destructive/10" onClick={() => void openCancel(orderNo)}>
                                    <Ban className="w-3.5 h-3.5" /> Cancel
                                  </Button>
                                )}
                              </div>
                            </>
                          ) : null}
                        </div>
                      )}
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* What's included */}
      <Dialog open={!!info} onOpenChange={(o) => !o && setInfo(null)}>
        <DialogContent className="w-[calc(100%-1.5rem)] max-w-lg max-h-[80vh] flex flex-col gap-3 p-4 sm:p-6">
          <DialogHeader>
            <DialogTitle>{info?.item.name}</DialogTitle>
            <DialogDescription>{info?.item.no_of_tests ? `${info.item.no_of_tests} tests included` : "What's included"}</DialogDescription>
          </DialogHeader>
          <div className="overflow-y-auto space-y-3 text-xs">
            {!info?.groups ? (
              <p className="text-muted-foreground flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" /> Loading…</p>
            ) : info.error ? (
              <p className="text-destructive">{info.error}</p>
            ) : info.groups.length === 0 ? (
              <p className="text-muted-foreground">No breakdown is available for this item.</p>
            ) : (
              info.groups.map((g) => (
                <div key={g.group}>
                  <div className="font-semibold text-foreground mb-1">{g.group}</div>
                  <div className="text-muted-foreground">{g.tests.join(", ")}</div>
                </div>
              ))
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Cancel */}
      <Dialog open={!!cancelFor} onOpenChange={(o) => !o && !cancelling && setCancelFor(null)}>
        <DialogContent className="w-[calc(100%-1.5rem)] max-w-md p-4 sm:p-6">
          <DialogHeader>
            <DialogTitle>Cancel this booking?</DialogTitle>
            <DialogDescription>This can't be undone. Tell us why so we can improve.</DialogDescription>
          </DialogHeader>
          <ReasonPicker reasons={cancelReasons} value={cancelKey} onChange={setCancelKey} otherKey="CANCEL_OTHER_CUSTOMER" text={cancelText} onText={setCancelText} />
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" size="sm" disabled={cancelling} onClick={() => setCancelFor(null)}>Keep booking</Button>
            <Button type="button" size="sm" variant="destructive" disabled={cancelling || !cancelKey || (cancelKey === "CANCEL_OTHER_CUSTOMER" && !cancelText.trim())} onClick={() => void confirmCancel()}>
              {cancelling ? <Loader2 className="w-4 h-4 animate-spin" /> : "Cancel booking"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Reschedule */}
      <Dialog open={!!resFor} onOpenChange={(o) => !o && !rescheduling && setResFor(null)}>
        <DialogContent className="w-[calc(100%-1.5rem)] max-w-md max-h-[85vh] overflow-y-auto p-4 sm:p-6">
          <DialogHeader>
            <DialogTitle>Reschedule collection</DialogTitle>
            <DialogDescription>Pick a new date and time.</DialogDescription>
          </DialogHeader>
          <ReasonPicker reasons={resReasons} value={resKey} onChange={setResKey} otherKey="RESCHEDULE_OTHER_DSA" text={resText} onText={setResText} />
          <div className="space-y-1.5">
            <Label htmlFor="tc-res-date" className="text-xs">New date</Label>
            <Input id="tc-res-date" type="date" value={resDate} min={istDate(0)} max={istDate(MAX_DAYS_AHEAD)} onChange={(e) => setResDate(e.target.value)} className="max-w-[200px]" />
          </div>
          {resSlotsLoading ? (
            <p className="text-xs text-muted-foreground flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin text-teal-600" /> Finding available times…</p>
          ) : resSlotsError ? (
            <p className="text-xs text-destructive">{resSlotsError}</p>
          ) : resChips.length === 0 ? (
            <p className="text-xs text-muted-foreground">No time slots are available on this date. Try another day.</p>
          ) : (
            <div className="grid grid-cols-3 gap-2">
              {resChips.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setResSlot(s.start_time)}
                  aria-pressed={resSlot === s.start_time}
                  className={`py-2 rounded-lg border text-xs font-medium transition-colors ${resSlot === s.start_time ? "bg-teal-600 text-white border-teal-600" : "border-border hover:border-teal-500/50"}`}
                >
                  {formatClock(s.start_time)}
                </button>
              ))}
            </div>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" size="sm" disabled={rescheduling} onClick={() => setResFor(null)}>Close</Button>
            <Button type="button" size="sm" className="bg-teal-600 hover:bg-teal-700 text-white" disabled={rescheduling || !resKey || !resSlot || (resKey === "RESCHEDULE_OTHER_DSA" && !resText.trim())} onClick={() => void confirmReschedule()}>
              {rescheduling ? <Loader2 className="w-4 h-4 animate-spin" /> : "Confirm new time"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
};

// ------------------------------------------------------------------------ small pieces

const StepTitle: React.FC<{ n: number; title: string; subtitle?: string; right?: React.ReactNode }> = ({ n, title, subtitle, right }) => (
  <div className="flex items-center justify-between gap-3">
    <div>
      <h3 className="text-sm font-bold text-foreground flex items-center gap-2">
        <span className="w-5 h-5 rounded-full bg-teal-500/20 text-teal-600 text-xs flex items-center justify-center font-bold">{n}</span>
        {title}
      </h3>
      {subtitle && <p className="text-xs text-muted-foreground mt-0.5">{subtitle}</p>}
    </div>
    {right}
  </div>
);

const ReasonPicker: React.FC<{
  reasons: Reason[];
  value: string;
  onChange: (key: string) => void;
  otherKey: string;
  text: string;
  onText: (value: string) => void;
}> = ({ reasons, value, onChange, otherKey, text, onText }) => (
  <div className="space-y-2">
    {reasons.length === 0 ? (
      <p className="text-xs text-muted-foreground flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" /> Loading…</p>
    ) : (
      <div className="space-y-1.5" role="radiogroup" aria-label="Reason">
        {reasons.map((r) => (
          <button
            key={r.key}
            type="button"
            role="radio"
            aria-checked={value === r.key}
            onClick={() => onChange(r.key)}
            className={`w-full text-left px-3 py-2 rounded-lg border text-xs transition-colors ${value === r.key ? "border-teal-500 bg-teal-500/10 text-foreground" : "border-border text-muted-foreground hover:border-teal-500/40"}`}
          >
            {r.label}
          </button>
        ))}
      </div>
    )}
    {value === otherKey && (
      <Input value={text} onChange={(e) => onText(e.target.value)} maxLength={250} placeholder="Tell us a little more" aria-label="Other reason" />
    )}
  </div>
);

export default ThyrocareLabTests;
