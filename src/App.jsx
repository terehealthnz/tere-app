import React, { Suspense, lazy, useEffect } from 'react'
import { Routes, Route, Navigate, useNavigate } from 'react-router-dom'

// Global click delegate for .navbar-brand so the Tere wordmark is
// clickable → "/" on every page without having to touch 25+ components
// one at a time (Patrick 2026-10-03). Cheaper than wrapping each span.
function BrandClickHandler() {
  const navigate = useNavigate()
  useEffect(() => {
    const onClick = (e) => {
      const el = e.target.closest?.('.navbar-brand')
      if (!el) return
      // Already-wired elements (VitalsCapture etc.) set their own onClick
      // via React handlers; those bubble DOM clicks here too, so the extra
      // navigate('/') is harmless — react-router dedupes identical nav.
      e.preventDefault()
      navigate('/')
    }
    document.addEventListener('click', onClick)
    return () => document.removeEventListener('click', onClick)
  }, [navigate])
  return null
}

function isChunkError(error) {
  const msg = error?.message || ''
  // Vite lazy-load failures after a redeploy come in several flavours
  // depending on browser + timing. All map to "the JS chunk hash the
  // bundle wants no longer exists on the server, so index.html was
  // returned instead" — a hard reload picks up the fresh hashes.
  return msg.includes('dynamically imported module') ||
         msg.includes('Loading chunk') ||
         msg.includes('Failed to fetch dynamically imported') ||
         msg.includes('Importing a module script failed') ||
         msg.includes('MIME type of "text/html"') ||
         msg.includes('module script but the server responded') ||
         error?.name === 'ChunkLoadError'
}

class ChunkErrorBoundary extends React.Component {
  state = { hasError: false, chunkError: false }

  static getDerivedStateFromError(error) {
    return { hasError: true, chunkError: isChunkError(error) }
  }

  componentDidCatch(error) {
    if (isChunkError(error)) {
      const key = 'tere_chunk_reload'
      if (!sessionStorage.getItem(key)) {
        sessionStorage.setItem(key, '1')
        // location.reload() actually reloads even when the URL has a hash
        // fragment (e.g. /waiting#id=...). Assigning href = href silently
        // no-ops in Chrome when only the fragment differs, which pinned
        // the boundary on "Updating app…" forever after a redeploy.
        window.location.reload()
      } else {
        sessionStorage.removeItem(key)
        // Second failure: don't loop — fall through to show manual reload button
        this.setState({ chunkError: false })
      }
    }
  }

  render() {
    if (!this.state.hasError) return this.props.children
    if (this.state.chunkError) {
      return (
        <div style={{ display:'flex', alignItems:'center', justifyContent:'center', minHeight:'100dvh', background:'#F7F5F0' }}>
          <div style={{ textAlign:'center', fontFamily:'Plus Jakarta Sans, sans-serif' }}>
            <div className="spinner" style={{ margin:'0 auto 1rem' }} />
            <div style={{ color:'#6B7280', fontSize:'.9rem' }}>Updating app…</div>
          </div>
        </div>
      )
    }
    return (
      <div style={{ display:'flex', alignItems:'center', justifyContent:'center', minHeight:'100dvh', flexDirection:'column', gap:'1rem', fontFamily:'Plus Jakarta Sans, sans-serif', padding:'2rem', textAlign:'center', background:'#F7F5F0' }}>
        <div style={{ fontSize:'1.25rem', fontWeight:700, color:'#0D2B45' }}>Something went wrong.</div>
        <div style={{ fontSize:'.9rem', color:'#6B7280' }}>Please reload to try again.</div>
        <button onClick={() => window.location.reload()} style={{ background:'#0B6E76', color:'white', border:'none', borderRadius:99, padding:'.75rem 1.5rem', fontWeight:700, cursor:'pointer', fontSize:'1rem', fontFamily:'Plus Jakarta Sans, sans-serif' }}>Reload</button>
      </div>
    )
  }
}

// Eager: root screens shown immediately on first load
import Landing from './pages/Landing'
import { REGIONS, detectRegion } from './lib/region'
import TereIntro from './components/patient/TereIntro'

// Lazy: everything else split into separate chunks
const IntakeForm          = lazy(() => import('./components/patient/IntakeForm'))
const AITriage            = lazy(() => import('./components/patient/AITriage'))
const AvailabilityCheck   = lazy(() => import('./components/patient/AvailabilityCheck'))
const VitalsCapture       = lazy(() => import('./components/patient/VitalsCapture'))
const WaitingRoom         = lazy(() => import('./components/patient/WaitingRoom'))
const PatientCall         = lazy(() => import('./components/patient/PatientCall'))
const PostConsult         = lazy(() => import('./components/patient/PostConsult'))
const Payment             = lazy(() => import('./components/patient/Payment'))
const PaymentReturn       = lazy(() => import('./pages/patient/PaymentReturn'))
const ConsultationType    = lazy(() => import('./pages/patient/ConsultationType'))
const MessageSent         = lazy(() => import('./pages/patient/MessageSent'))
const Waitlisted          = lazy(() => import('./pages/patient/Waitlisted'))
const ResumePayment       = lazy(() => import('./pages/patient/ResumePayment'))
const TriageReview        = lazy(() => import('./pages/patient/TriageReview'))
const BookAppointment     = lazy(() => import('./pages/patient/BookAppointment'))
const BookingChange       = lazy(() => import('./pages/patient/BookingChange'))
const BookingCancel       = lazy(() => import('./pages/patient/BookingCancel'))
const BookingJoin         = lazy(() => import('./pages/patient/BookingJoin'))
const ConsultationSummary = lazy(() => import('./pages/patient/ConsultationSummary'))
const RepeatPrescription  = lazy(() => import('./pages/patient/RepeatPrescription'))
const ForwardRecords      = lazy(() => import('./pages/patient/ForwardRecords'))
const PatientPortal        = lazy(() => import('./pages/patient/PatientPortal'))
const MyMedications        = lazy(() => import('./pages/patient/MyMedications'))
const MyGP                 = lazy(() => import('./pages/patient/MyGP'))
const MyResults            = lazy(() => import('./pages/patient/MyResults'))
const WorkLanding          = lazy(() => import('./pages/patient/WorkLanding'))
const WorkIntake           = lazy(() => import('./pages/patient/WorkIntake'))
const ArcEntry             = lazy(() => import('./pages/patient/ArcEntry'))
const ClinicianLogin      = lazy(() => import('./components/clinician/Login'))
const Dashboard           = lazy(() => import('./components/clinician/Dashboard'))
const ConsultView         = lazy(() => import('./components/clinician/ConsultView'))
const Admin               = lazy(() => import('./components/clinician/Admin'))
const AdminChrome         = lazy(() => import('./components/clinician/AdminChrome'))
const AdminMessagesPage   = lazy(() => import('./pages/clinician/AdminSubPage').then(m => ({ default: m.AdminMessagesPage })))
const AdminChatPage       = lazy(() => import('./pages/clinician/AdminSubPage').then(m => ({ default: m.AdminChatPage })))
const AdminAnalyticsPage  = lazy(() => import('./pages/clinician/AdminSubPage').then(m => ({ default: m.AdminAnalyticsPage })))
const AdminBookingsPage   = lazy(() => import('./pages/clinician/AdminSubPage').then(m => ({ default: m.AdminBookingsPage })))
const AdminFlags          = lazy(() => import('./pages/clinician/AdminFlags'))
const AdminTriageRuns     = lazy(() => import('./pages/clinician/AdminTriageRuns'))
const AdminOpsDrafts      = lazy(() => import('./pages/clinician/AdminOpsDrafts'))
const AdminPractices      = lazy(() => import('./pages/clinician/AdminPractices'))
const AdminPracticeDetail = lazy(() => import('./pages/clinician/AdminPracticeDetail'))
const AdminPartnerNetworks      = lazy(() => import('./pages/clinician/AdminPartnerNetworks'))
const AdminPartnerNetworkDetail = lazy(() => import('./pages/clinician/AdminPartnerNetworkDetail'))
const AdminPracticeStaff        = lazy(() => import('./pages/clinician/AdminPracticeStaff'))
const PracticeAdmin       = lazy(() => import('./pages/clinician/PracticeAdmin'))
const PracticeAdminQueue  = lazy(() => import('./pages/clinician/PracticeAdminQueue'))
const PracticeAdminAppointments = lazy(() => import('./pages/clinician/PracticeAdminAppointments'))
// GP PMS parity (2026-12-12 — six parallel agent builds)
const AdminAppointments    = lazy(() => import('./pages/clinician/AdminAppointments'))
const AdminImmunisations   = lazy(() => import('./pages/clinician/AdminImmunisations'))
const AdminDrugInteractions = lazy(() => import('./pages/clinician/AdminDrugInteractions'))
const AdminPhoQi           = lazy(() => import('./pages/clinician/AdminPhoQi'))
const AdminHouseholds      = lazy(() => import('./pages/clinician/AdminHouseholds'))
const AdminRecallTemplates = lazy(() => import('./pages/clinician/AdminRecallTemplates'))
const PracticeReceptionist = lazy(() => import('./pages/practice/PracticeReceptionist'))
const NotesCompletion     = lazy(() => import('./pages/clinician/NotesCompletion'))
const ChangePassword      = lazy(() => import('./pages/clinician/ChangePassword'))
const MfaRequired         = lazy(() => import('./components/clinician/MfaRequired'))
const ComplianceRequired  = lazy(() => import('./components/clinician/ComplianceRequired'))
const ForgotPassword      = lazy(() => import('./pages/clinician/ForgotPassword'))
const ResetPassword       = lazy(() => import('./pages/clinician/ResetPassword'))
const RadiologyReports    = lazy(() => import('./pages/clinician/RadiologyReports'))
const ProviderApp         = lazy(() => import('./pages/clinician/ProviderApp'))
const ClinicianPatient    = lazy(() => import('./pages/clinician/ClinicianPatient'))
const ProviderConsult     = lazy(() => import('./pages/clinician/ProviderConsult'))
const ProviderNotes       = lazy(() => import('./pages/clinician/ProviderNotes'))
const ProviderEarnings    = lazy(() => import('./pages/clinician/ProviderEarnings'))
const ProviderTestCall    = lazy(() => import('./pages/clinician/ProviderTestCall'))
const AdminApp            = lazy(() => import('./pages/clinician/AdminApp'))
const AdminPayroll        = lazy(() => import('./pages/clinician/AdminPayroll'))
const AdminPSO            = lazy(() => import('./pages/clinician/AdminPSO'))
const ProviderStateLicenses = lazy(() => import('./pages/clinician/ProviderStateLicenses'))
const MyProfile           = lazy(() => import('./pages/clinician/MyProfile'))
const MyRuralShifts       = lazy(() => import('./pages/clinician/MyRuralShifts'))
const MyRuralQueue        = lazy(() => import('./pages/clinician/MyRuralQueue'))
const PhoCoordinator      = lazy(() => import('./pages/clinician/PhoCoordinator'))
const GpCoverLanding      = lazy(() => import('./pages/public/GpCoverLanding'))
const GpCoverBook         = lazy(() => import('./pages/public/GpCoverBook'))
const GpCoverJoin         = lazy(() => import('./pages/public/GpCoverJoin'))
const AdminStateLicenses  = lazy(() => import('./pages/clinician/AdminStateLicenses'))
const ProviderInbox       = lazy(() => import('./pages/clinician/ProviderInbox'))
const RecallDashboard     = lazy(() => import('./pages/clinician/RecallDashboard'))
const Employers           = lazy(() => import('./pages/Employers'))
const PrivacyPolicy       = lazy(() => import('./pages/PrivacyPolicy'))
const Terms               = lazy(() => import('./pages/Terms'))
const Careers             = lazy(() => import('./pages/Careers'))
const CareersApply         = lazy(() => import('./pages/CareersApply'))
const InterviewJoin        = lazy(() => import('./pages/InterviewJoin'))
const InterviewPickTime    = lazy(() => import('./pages/InterviewPickTime'))
const OfferSign            = lazy(() => import('./pages/OfferSign'))
const ReferenceRespond     = lazy(() => import('./pages/ReferenceRespond'))
const ProvideReferees      = lazy(() => import('./pages/ProvideReferees'))
const OnboardingSetup      = lazy(() => import('./pages/OnboardingSetup'))
const InterviewEnded       = lazy(() => import('./pages/InterviewEnded'))
const InterviewerRoom      = lazy(() => import('./pages/InterviewerRoom'))
const MeetingJoin          = lazy(() => import('./pages/MeetingJoin'))
const MeetingHostRoom      = lazy(() => import('./pages/MeetingHostRoom'))
const Rate                = lazy(() => import('./pages/Rate'))
const Complaints          = lazy(() => import('./pages/Complaints'))
const Watch               = lazy(() => import('./pages/Watch'))
const Waitlist            = lazy(() => import('./pages/Waitlist'))
import BetaBanner from './components/BetaBanner'
import SessionIdleGuard from './components/clinician/SessionIdleGuard'
import StuckHelperWidget from './components/patient/StuckHelperWidget'
import FunnelTracker from './components/FunnelTracker'
import NativeShell from './lib/NativeShell'
const Contact             = lazy(() => import('./pages/patient/Contact'))
const Feedback            = lazy(() => import('./pages/patient/Feedback'))
const Testimonials        = lazy(() => import('./pages/public/Testimonials'))
const BookGP              = lazy(() => import('./pages/patient/BookGP'))
const AdminGpConfig       = lazy(() => import('./pages/clinician/AdminGpConfig'))
const Accessibility       = lazy(() => import('./pages/Accessibility'))
const DemoLanding         = lazy(() => import('./pages/demo/DemoLanding'))
const DemoPatient         = lazy(() => import('./pages/demo/DemoPatient'))
const DemoProvider        = lazy(() => import('./pages/demo/DemoProvider'))
const DemoAdmin           = lazy(() => import('./pages/demo/DemoAdmin'))
const AsyncMessage        = lazy(() => import('./pages/patient/AsyncMessage'))
const VitalsValidate      = lazy(() => import('./pages/patient/VitalsValidate'))
const VitalsValidateDash  = lazy(() => import('./pages/patient/VitalsValidateDashboard'))
const RppgReplay          = lazy(() => import('./pages/patient/RppgReplay'))
const VitalsValidatePIS   = lazy(() => import('./pages/patient/VitalsValidateParticipantInfo'))
const ConsentPage         = lazy(() => import('./pages/patient/ConsentPage'))
const USLanding           = lazy(() => import('./pages/us/USLanding'))
const USStart             = lazy(() => import('./pages/us/USStart'))
const HipaaNotice         = lazy(() => import('./pages/us/HipaaNotice'))
const AULanding           = lazy(() => import('./pages/au/AULanding'))
const TereCorporate       = lazy(() => import('./pages/corporate/TereCorporate'))
const TereGPLanding       = lazy(() => import('./pages/corporate/TereGPLanding'))
const TereGPStart         = lazy(() => import('./pages/corporate/TereGPStart'))

const Spinner = () => (
  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100dvh', background: '#F7F5F0' }}>
    <div className="spinner" />
  </div>
)

function PwaRoot() {
  const isPWA = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true
  if (isPWA) {
    const portal = localStorage.getItem('tere_portal')
    if (portal === 'provider') return <Navigate to="/provider" replace />
    if (portal === 'admin') return <Navigate to="/admin" replace />
    return <Navigate to="/start" replace />
  }
  const region = detectRegion()
  // ?preview=au on the corporate host loads the (unlisted) AULanding for
  // internal reference — otherwise the AU preview is not routed since
  // the AU beta was retired 2026-08-21. See region.js for full context.
  if (region === REGIONS.CORP) {
    if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('preview') === 'au') {
      return <AULanding />
    }
    // tere.co.nz is being repurposed 2026-10-01 from "corporate pitch page"
    // into the Tere GP (virtual general practice) product. The GP flow
    // itself isn't built yet, so the root serves a Coming Soon / Beta
    // landing with Marlborough PHO + Triple O partnership context. The
    // previous TereCorporate page is still reachable at /corporate on
    // BOTH tere.co.nz and terehealth.co.nz (same React component, same
    // deployment — stays inside Blacklock's pentest coverage).
    return <TereGPLanding />
  }
  if (region === REGIONS.US) return <USLanding />
  if (region === REGIONS.AU) return <AULanding />
  return <Landing />
}

// /start dispatches by region. US visitors get the US intake flow
// (state licence gate + intent capture). AU visitors bounce back to
// the AULanding waitlist section unless they carry the beta bypass
// (sessionStorage.tere_beta_bypass, set by visiting any AU URL with
// ?dev=beta). Everyone else keeps the existing NZ TereIntro flow.
function StartRouter() {
  const region = detectRegion()
  if (region === REGIONS.US) return <USStart />
  if (region === REGIONS.CORP) {
    // Behind-beta Tere GP intake: /gp-start sets this flag then nav's to
    // /start. When set, run the NZ intake flow directly on tere.co.nz
    // instead of redirecting to terehealth.co.nz, so the full consult
    // (triage → vitals → payment → waiting → call) can be exercised
    // against the GP product URL. Flag is cleared when the patient
    // session ends.
    const gpMode = (() => { try { return sessionStorage.getItem('tere_gp_consult') === '1' } catch { return false } })()
    if (gpMode) return <TereIntro />
    // Default: corporate host has no acute intake — send /start visitors
    // to the NZ patient service.
    if (typeof window !== 'undefined') window.location.href = 'https://terehealth.co.nz/start'
    return null
  }
  if (region === REGIONS.AU) {
    const bypass = (() => { try { return sessionStorage.getItem('tere_beta_bypass') === '1' } catch { return false } })()
    if (!bypass) return <Navigate to="/#waitlist" replace />
    // Bypass on: fall through so Patrick / testers can continue building
    // against the real AU intake flow (TereIntro → triage → …). AU
    // patients never see this without the query-param dev unlock.
  }
  return <TereIntro />
}

// /waitlist dispatches by region.
//   NZ  → dedicated Waitlist page (Tere Health branded)
//   US  → landing (Tere Care has its own state-picker CTA, no waitlist page)
//   AU  → landing waitlist section (AULanding has the form inline)
function WaitlistRouter() {
  const region = detectRegion()
  if (region === REGIONS.US) return <Navigate to="/" replace />
  if (region === REGIONS.AU) return <Navigate to="/#waitlist" replace />
  if (region === REGIONS.CORP) {
    // Corporate host has no waitlist — send visitors to the NZ waitlist.
    if (typeof window !== 'undefined') window.location.href = 'https://terehealth.co.nz/waitlist'
    return null
  }
  return <Waitlist />
}

export default function App() {
  return (
    <ChunkErrorBoundary>
    <NativeShell />
    <BetaBanner />
    <SessionIdleGuard />
    <StuckHelperWidget />
    <FunnelTracker />
    <BrandClickHandler />
    <Suspense fallback={<Spinner />}>
      <Routes>
        <Route path="/"                       element={<PwaRoot />} />
        {/* Corporate / partnership page — same component on both domains.
            tere.co.nz/corporate and terehealth.co.nz/corporate both land
            here. Previously served at tere.co.nz/ root; moved 2026-10-01
            when tere.co.nz was repurposed as the Tere GP coming-soon
            product landing. */}
        <Route path="/corporate"              element={<TereCorporate />} />
        {/* Behind-beta Tere GP intake. Not linked from the public TereGPLanding.
            Sets a sessionStorage flag + navigates to /start; StartRouter's CORP
            branch respects the flag and runs the full NZ intake flow on
            tere.co.nz instead of redirecting away. Consult is tagged
            consult_mode='gp' via src/lib/supabase.js createConsultation. */}
        <Route path="/gp-start"               element={<TereGPStart />} />
        <Route path="/start"                  element={<StartRouter />} />
        <Route path="/notice-of-privacy-practices" element={<HipaaNotice />} />
        <Route path="/consent"                element={<ConsentPage />} />
        <Route path="/triage"                 element={<AITriage />} />
        <Route path="/vitals"                 element={<VitalsCapture />} />
        <Route path="/vitals/:id"             element={<VitalsCapture />} />
        <Route path="/consultation-type"      element={<ConsultationType />} />
        <Route path="/payment"                element={<Payment />} />
        <Route path="/payment-return"         element={<PaymentReturn />} />
        <Route path="/message-sent"           element={<MessageSent />} />
        <Route path="/waiting"                element={<WaitingRoom />} />
        <Route path="/waiting/:id"            element={<WaitingRoom />} />
        <Route path="/call"                   element={<PatientCall />} />
        <Route path="/waitlisted"             element={<Waitlisted />} />
        <Route path="/waitlisted/:id"         element={<Waitlisted />} />
        <Route path="/resume"                 element={<ResumePayment />} />
        <Route path="/resume/:id"             element={<ResumePayment />} />
        <Route path="/triage-review"          element={<TriageReview />} />
        <Route path="/done"                   element={<PostConsult />} />
        {/* BOOKING — gated at runtime by feature_flags.gp_scheduled_booking_enabled
            (see src/components/patient/TereIntro.jsx for the CTA gate and
            api/_gp-slots.js / api/_gp-book.js for the server gate). The /book
            route below renders <BookGP />. The older <BookAppointment />
            component ($15 Stripe reservation flow) is intentionally not
            routed anymore but the file remains for reference. */}
        <Route path="/booking/change"         element={<BookingChange />} />
        <Route path="/booking/change/:id"     element={<BookingChange />} />
        <Route path="/booking/cancel"         element={<BookingCancel />} />
        <Route path="/booking/cancel/:id"     element={<BookingCancel />} />
        <Route path="/booking/join"           element={<BookingJoin />} />
        <Route path="/booking/join/:id"       element={<BookingJoin />} />
        <Route path="/my-consultation/:token" element={<ConsultationSummary />} />
        <Route path="/repeat-rx"              element={<RepeatPrescription />} />
        <Route path="/portal/forward-records/:token" element={<ForwardRecords />} />
        <Route path="/work/:slug"             element={<WorkLanding />} />
        <Route path="/work/:slug/intake"      element={<WorkIntake />} />
        <Route path="/practice/:slug/send-patient" element={<PracticeReceptionist />} />
        <Route path="/arc/:slug"              element={<ArcEntry />} />
        <Route path="/complaints"             element={<Complaints />} />
        <Route path="/watch"                  element={<Watch />} />
        <Route path="/waitlist"               element={<WaitlistRouter />} />
        <Route path="/contact"                element={<Contact />} />
        <Route path="/feedback"               element={<Feedback />} />
        <Route path="/testimonials"           element={<Testimonials />} />
        <Route path="/book"                   element={<BookGP />} />
        <Route path="/accessibility"          element={<Accessibility />} />
        <Route path="/patient/portal"         element={<PatientPortal />} />
        <Route path="/patient/medications"    element={<MyMedications />} />
        <Route path="/patient/gp"             element={<MyGP />} />
        <Route path="/patient/results"        element={<MyResults />} />
        <Route path="/provider"               element={<ProviderApp />} />
        <Route path="/provider/consult/:id"   element={<ProviderConsult />} />
        <Route path="/clinician/patient/:id"  element={<ClinicianPatient />} />
        <Route path="/provider/notes/:id"     element={<ProviderNotes />} />
        {/* /admin used to render AdminApp (a mobile-first dashboard with
            bottom-nav tabs). Patrick's call 2026-12-01: kill the mobile shell
            and route /admin at the desktop Admin panel directly so there's
            only one admin surface app-wide. The legacy AdminApp tabs
            (Messages, Tere Chat, Analytics, Bookings) are reached via
            standalone sub-pages so the desktop menu dropdown can link them. */}
        {/* Epic-style admin layout (2026-12-13): AdminChrome renders the
            persistent navy top nav + collapsible left sidebar once, and
            every admin-prefixed child route mounts inside its <Outlet />.
            Keeps the sidebar visible across all admin surfaces. */}
        <Route element={<AdminChrome />}>
          <Route path="/admin"                  element={<Admin />} />
          <Route path="/admin/messages"         element={<AdminMessagesPage />} />
          <Route path="/admin/chat"             element={<AdminChatPage />} />
          <Route path="/admin/analytics"        element={<AdminAnalyticsPage />} />
          <Route path="/admin/bookings"         element={<AdminBookingsPage />} />
          <Route path="/admin/payroll"          element={<AdminPayroll />} />
          <Route path="/clinician/pso"          element={<AdminPSO />} />
          <Route path="/clinician/admin"        element={<Admin />} />
          <Route path="/clinician/admin/flags"  element={<AdminFlags />} />
          <Route path="/clinician/admin/triage-runs" element={<AdminTriageRuns />} />
          <Route path="/clinician/admin/ops-drafts"  element={<AdminOpsDrafts />} />
          <Route path="/clinician/admin/practices"       element={<AdminPractices />} />
          <Route path="/clinician/admin/practices/:id"   element={<AdminPracticeDetail />} />
          <Route path="/clinician/admin/partner-networks"     element={<AdminPartnerNetworks />} />
          <Route path="/clinician/admin/partner-networks/:id" element={<AdminPartnerNetworkDetail />} />
          <Route path="/clinician/admin/practice-staff"       element={<AdminPracticeStaff />} />
          <Route path="/clinician/admin/appointments"      element={<AdminAppointments />} />
          <Route path="/clinician/admin/immunisations"     element={<AdminImmunisations />} />
          <Route path="/clinician/admin/drug-interactions" element={<AdminDrugInteractions />} />
          <Route path="/clinician/admin/pho-qi"            element={<AdminPhoQi />} />
          <Route path="/clinician/admin/households"        element={<AdminHouseholds />} />
          <Route path="/clinician/admin/recall-templates"  element={<AdminRecallTemplates />} />
          <Route path="/clinician/admin/state-licenses" element={<AdminStateLicenses />} />
          <Route path="/clinician/admin/gp-config"      element={<AdminGpConfig />} />
          <Route path="/vitals-validate/dashboard"      element={<VitalsValidateDash />} />
        </Route>
        <Route path="/provider/earnings"      element={<ProviderEarnings embedded={false} />} />
        <Route path="/provider/test-call"     element={<ProviderTestCall />} />
        <Route path="/clinician"              element={<ClinicianLogin />} />
        <Route path="/login"                  element={<ClinicianLogin />} />
        <Route path="/staff"                  element={<ClinicianLogin />} />
        <Route path="/clinician/dashboard"    element={<Dashboard />} />
        <Route path="/clinician/profile"      element={<MyProfile />} />
        <Route path="/clinician/rural-shifts" element={<MyRuralShifts />} />
        <Route path="/clinician/rural-queue"  element={<MyRuralQueue />} />
        <Route path="/clinician/pho-coordinator" element={<PhoCoordinator />} />
        <Route path="/practice-admin"              element={<PracticeAdmin />} />
        <Route path="/practice-admin/queue"        element={<PracticeAdminQueue />} />
        <Route path="/practice-admin/appointments" element={<PracticeAdminAppointments />} />
        <Route path="/gp/:slug"               element={<GpCoverLanding />} />
        <Route path="/gp/:slug/book"          element={<GpCoverBook />} />
        <Route path="/gp/:slug/join"          element={<GpCoverJoin />} />
        <Route path="/clinician/change-password" element={<ChangePassword />} />
        <Route path="/clinician/mfa-required"    element={<MfaRequired />} />
        <Route path="/clinician/compliance-required" element={<ComplianceRequired />} />
        <Route path="/clinician/forgot-password" element={<ForgotPassword />} />
        <Route path="/clinician/reset-password"  element={<ResetPassword />} />
        <Route path="/clinician/reports"         element={<RadiologyReports />} />
        <Route path="/clinician/state-licenses"       element={<ProviderStateLicenses />} />
        <Route path="/clinician/inbox"                element={<ProviderInbox />} />
        <Route path="/clinician/recalls"              element={<RecallDashboard />} />
        <Route path="/clinician/consult/:id"  element={<ConsultView />} />
        <Route path="/clinician/notes/:id"    element={<NotesCompletion />} />
        <Route path="/careers"                element={<Careers />} />
        <Route path="/careers/apply"          element={<CareersApply />} />
        <Route path="/careers/apply/:slug"    element={<CareersApply />} />
        <Route path="/interview/pick/:token"  element={<InterviewPickTime />} />
        <Route path="/interview/:token"       element={<InterviewJoin />} />
        <Route path="/offer/sign/:token"      element={<OfferSign />} />
        <Route path="/reference/respond/:token" element={<ReferenceRespond />} />
        <Route path="/references/provide/:token" element={<ProvideReferees />} />
        <Route path="/onboarding/setup/:token" element={<OnboardingSetup />} />
        <Route path="/interview-ended"        element={<InterviewEnded />} />
        <Route path="/interview-room"         element={<InterviewerRoom />} />
        <Route path="/meet/:token"            element={<MeetingJoin />} />
        <Route path="/meeting-host"           element={<MeetingHostRoom />} />
        <Route path="/employers"              element={<Employers />} />
        <Route path="/rate"                   element={<Rate />} />
        <Route path="/rate/:id"               element={<Rate />} />
        <Route path="/privacy"                element={<PrivacyPolicy />} />
        <Route path="/landing"                element={<Landing />} />
        <Route path="/terms"                  element={<Terms />} />
        <Route path="/demo"                       element={<DemoLanding />} />
        <Route path="/demo/patient"               element={<DemoPatient />} />
        <Route path="/demo/provider"              element={<DemoProvider />} />
        <Route path="/demo/admin"                 element={<DemoAdmin />} />
        <Route path="/async-message"              element={<AsyncMessage />} />
        <Route path="/async-message/:id"          element={<AsyncMessage />} />
        <Route path="/vitals-validate"                     element={<VitalsValidate />} />
        <Route path="/rppg-replay"                         element={<RppgReplay />} />
        <Route path="/vitals-validate/participant-info"    element={<VitalsValidatePIS />} />
        <Route path="*"                           element={<Navigate to="/" replace />} />
      </Routes>
    </Suspense>
    </ChunkErrorBoundary>
  )
}
