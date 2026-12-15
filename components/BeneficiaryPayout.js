// components/BeneficiaryPayout.js
// Admin-only: add/edit a member's payout beneficiary and send a real Cashfree payout.
// Usage: <BeneficiaryPayoutButton member={member} />  (self-contained button + modal)
import React, { useState, useEffect, useCallback } from 'react';
import {
  View, Text, TouchableOpacity, Modal, TextInput, ScrollView, ActivityIndicator, StyleSheet,
} from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import {
  doc, getDoc, updateDoc, setDoc, collection, query, where, getDocs, serverTimestamp,
} from 'firebase/firestore';
import { db, getAuthInstance } from '../config/firebase';

const API_URL = 'https://ngo-backend-production-25df.up.railway.app';
const EMPTY = { accountHolder: '', accountNumber: '', ifsc: '', bankName: '', upiId: '', phone: '', email: '' };

const authedFetch = async (path, opts = {}) => {
  const user = getAuthInstance().currentUser;
  if (!user) throw new Error('Not signed in');
  const token = await user.getIdToken();
  const r = await fetch(`${API_URL}${path}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, data };
};

const statusColor = (s) => {
  const v = String(s || '').toUpperCase();
  if (v === 'SUCCESS') return '#10B981';
  if (v === 'FAILED' || v === 'REJECTED' || v === 'REVERSED') return '#EF4444';
  return '#F59E0B';
};

export function BeneficiaryPayoutButton({ member, style, textStyle, iconSize = 14, label = 'Payout' }) {
  const [visible, setVisible] = useState(false);
  const [tab, setTab] = useState('beneficiary');
  const [form, setForm] = useState(EMPTY);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState(null);
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [paying, setPaying] = useState(false);
  const [history, setHistory] = useState([]);

  const memberId = member?.id;
  const memberName = member?.fullName || member?.name || 'Member';

  const loadBeneficiary = useCallback(async () => {
    try {
      const snap = await getDoc(doc(db, 'users', memberId));
      const b = snap.exists() ? snap.data().beneficiary : null;
      setForm({ ...EMPTY, phone: member?.phone || member?.mobile || '', email: member?.email || '', ...(b || {}) });
    } catch (e) { setMsg({ type: 'error', text: e.message }); }
  }, [memberId]);

  const loadHistory = useCallback(async () => {
    try {
      const snap = await getDocs(query(collection(db, 'cashfreePayouts'), where('memberId', '==', memberId)));
      const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      rows.sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));
      setHistory(rows);
    } catch (e) { /* ignore */ }
  }, [memberId]);

  useEffect(() => {
    if (visible) { setMsg(null); setConfirming(false); loadBeneficiary(); loadHistory(); }
  }, [visible]);

  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));

  const validate = () => {
    const hasBank = form.accountNumber.trim() && form.ifsc.trim();
    if (!hasBank && !form.upiId.trim()) return 'Enter bank account + IFSC, or a UPI ID';
    if (hasBank && !/^[A-Za-z]{4}0[A-Za-z0-9]{6}$/.test(form.ifsc.trim())) return 'Invalid IFSC code';
    if (hasBank && !/^\d{6,18}$/.test(form.accountNumber.trim())) return 'Account number must be 6-18 digits';
    if (!form.accountHolder.trim()) return 'Account holder name is required';
    if (String(form.phone).replace(/\D/g, '').slice(-10).length !== 10) return 'Valid 10-digit phone is required';
    return null;
  };

  const saveBeneficiary = async () => {
    const err = validate();
    if (err) return setMsg({ type: 'error', text: err });
    setSaving(true); setMsg(null);
    try {
      await updateDoc(doc(db, 'users', memberId), {
        beneficiary: {
          ...form,
          accountNumber: form.accountNumber.trim(),
          ifsc: form.ifsc.trim().toUpperCase(),
          upiId: form.upiId.trim(),
          updatedAt: new Date().toISOString(),
          updatedBy: getAuthInstance().currentUser?.uid || 'admin',
        },
      });
      setMsg({ type: 'ok', text: 'Beneficiary details saved' });
    } catch (e) { setMsg({ type: 'error', text: e.message }); }
    setSaving(false);
  };

  const startPay = () => {
    const err = validate();
    if (err) return setMsg({ type: 'error', text: `Save beneficiary first: ${err}` });
    if (!(Number(amount) >= 1)) return setMsg({ type: 'error', text: 'Enter an amount of at least ₹1' });
    setMsg(null); setConfirming(true);
  };

  const processPayout = async () => {
    setPaying(true); setMsg(null);
    const useUpi = !(form.accountNumber.trim() && form.ifsc.trim());
    const transferId = `pay_${String(memberId).replace(/[^a-zA-Z0-9]/g, '').slice(0, 10)}_${Date.now()}`;
    const amt = Number(amount);
    const ref = doc(db, 'cashfreePayouts', transferId);
    try {
      await setDoc(ref, {
        transferId, memberId, memberName, amount: amt, note: note || '',
        mode: useUpi ? 'upi' : 'banktransfer',
        account: useUpi ? form.upiId.trim() : `xxxx${form.accountNumber.trim().slice(-4)}`,
        status: 'INITIATED', processedBy: getAuthInstance().currentUser?.uid || 'admin',
        createdAt: serverTimestamp(),
      });
      const { ok, data } = await authedFetch('/api/payouts/transfer', {
        method: 'POST',
        body: JSON.stringify({
          transferId, amount: amt, name: form.accountHolder.trim(),
          accountNumber: useUpi ? '' : form.accountNumber.trim(),
          ifsc: useUpi ? '' : form.ifsc.trim().toUpperCase(),
          upiId: useUpi ? form.upiId.trim() : '',
          phone: form.phone, email: form.email,
        }),
      });
      if (!ok || !data.success) {
        await updateDoc(ref, { status: 'FAILED', error: data.message || 'Payout failed', updatedAt: serverTimestamp() });
        setMsg({ type: 'error', text: data.message || 'Payout failed' });
      } else {
        await updateDoc(ref, { status: data.status || 'RECEIVED', cfTransferId: data.cfTransferId || null, updatedAt: serverTimestamp() });
        setMsg({ type: 'ok', text: `Payout of ₹${amt} submitted (${data.status || 'RECEIVED'}). Refresh status below.` });
        setAmount(''); setNote('');
      }
    } catch (e) {
      setMsg({ type: 'error', text: e.message });
    }
    setConfirming(false); setPaying(false); loadHistory();
  };

  const refreshStatus = async (row) => {
    try {
      const { data } = await authedFetch(`/api/payouts/status/${encodeURIComponent(row.transferId)}`);
      const s = data.status || data.transfer_status;
      if (s) await updateDoc(doc(db, 'cashfreePayouts', row.id), { status: s, updatedAt: serverTimestamp() });
      loadHistory();
    } catch (e) { setMsg({ type: 'error', text: e.message }); }
  };

  const Field = ({ label: l, k, ...props }) => (
    <View style={s.fieldWrap}>
      <Text style={s.label}>{l}</Text>
      <TextInput style={s.input} value={String(form[k] ?? '')} onChangeText={(v) => set(k, v)} placeholderTextColor="#9ca3af" {...props} />
    </View>
  );

  return (
    <>
      <TouchableOpacity style={[s.btn, style]} onPress={() => setVisible(true)} activeOpacity={0.7}>
        <MaterialIcons name="account-balance" size={iconSize} color="#ffffff" />
        <Text style={[s.btnText, textStyle]}>{label}</Text>
      </TouchableOpacity>

      <Modal visible={visible} transparent animationType="slide" onRequestClose={() => setVisible(false)}>
        <View style={s.overlay}>
          <View style={s.sheet}>
            <View style={s.header}>
              <View style={{ flex: 1 }}>
                <Text style={s.title}>Beneficiary & Payout</Text>
                <Text style={s.sub}>{memberName}</Text>
              </View>
              <TouchableOpacity onPress={() => setVisible(false)}><MaterialIcons name="close" size={24} color="#374151" /></TouchableOpacity>
            </View>

            <View style={s.tabs}>
              {['beneficiary', 'payout'].map((t) => (
                <TouchableOpacity key={t} style={[s.tab, tab === t && s.tabOn]} onPress={() => { setTab(t); setMsg(null); setConfirming(false); }}>
                  <Text style={[s.tabText, tab === t && s.tabTextOn]}>{t === 'beneficiary' ? 'Beneficiary Details' : 'Process Payout'}</Text>
                </TouchableOpacity>
              ))}
            </View>

            {msg && <Text style={[s.msg, { color: msg.type === 'ok' ? '#047857' : '#B91C1C' }]}>{msg.text}</Text>}

            <ScrollView keyboardShouldPersistTaps="handled">
              {tab === 'beneficiary' ? (
                <View>
                  {Field({ label: 'Account Holder Name *', k: 'accountHolder' })}
                  {Field({ label: 'Bank Account Number', k: 'accountNumber', keyboardType: 'number-pad' })}
                  {Field({ label: 'IFSC Code', k: 'ifsc', autoCapitalize: 'characters' })}
                  {Field({ label: 'Bank Name (optional)', k: 'bankName' })}
                  {Field({ label: 'UPI ID (used if no bank account)', k: 'upiId', autoCapitalize: 'none' })}
                  {Field({ label: 'Phone *', k: 'phone', keyboardType: 'phone-pad' })}
                  {Field({ label: 'Email (optional)', k: 'email', autoCapitalize: 'none', keyboardType: 'email-address' })}
                  <TouchableOpacity style={[s.primary, saving && { opacity: 0.6 }]} onPress={saveBeneficiary} disabled={saving}>
                    {saving ? <ActivityIndicator color="#fff" /> : <Text style={s.primaryText}>Save Beneficiary</Text>}
                  </TouchableOpacity>
                </View>
              ) : (
                <View>
                  <Text style={s.hint}>
                    To: {form.accountHolder || '—'} · {form.accountNumber && form.ifsc ? `A/c xxxx${form.accountNumber.slice(-4)} (${String(form.ifsc).toUpperCase()})` : form.upiId || 'no instrument saved'}
                  </Text>
                  <View style={s.fieldWrap}>
                    <Text style={s.label}>Amount (₹) *</Text>
                    <TextInput style={s.input} value={amount} onChangeText={setAmount} keyboardType="decimal-pad" placeholder="0" placeholderTextColor="#9ca3af" />
                  </View>
                  <View style={s.fieldWrap}>
                    <Text style={s.label}>Note (optional)</Text>
                    <TextInput style={s.input} value={note} onChangeText={setNote} placeholder="e.g. Commission Dec 2026" placeholderTextColor="#9ca3af" />
                  </View>
                  {!confirming ? (
                    <TouchableOpacity style={s.primary} onPress={startPay}>
                      <Text style={s.primaryText}>Review Payout</Text>
                    </TouchableOpacity>
                  ) : (
                    <View style={s.confirmBox}>
                      <Text style={s.confirmText}>Send ₹{Number(amount)} to {form.accountHolder}? This moves real money and cannot be undone.</Text>
                      <View style={{ flexDirection: 'row', gap: 8 }}>
                        <TouchableOpacity style={[s.primary, { flex: 1, backgroundColor: '#6b7280' }]} onPress={() => setConfirming(false)} disabled={paying}>
                          <Text style={s.primaryText}>Cancel</Text>
                        </TouchableOpacity>
                        <TouchableOpacity style={[s.primary, { flex: 1, backgroundColor: '#10B981' }, paying && { opacity: 0.6 }]} onPress={processPayout} disabled={paying}>
                          {paying ? <ActivityIndicator color="#fff" /> : <Text style={s.primaryText}>Confirm & Pay</Text>}
                        </TouchableOpacity>
                      </View>
                    </View>
                  )}

                  <Text style={[s.label, { marginTop: 16 }]}>Payout History</Text>
                  {history.length === 0 && <Text style={s.hint}>No payouts yet</Text>}
                  {history.map((h) => (
                    <View key={h.id} style={s.row}>
                      <View style={{ flex: 1 }}>
                        <Text style={s.rowMain}>₹{h.amount} · {h.account}</Text>
                        <Text style={s.rowSub}>{h.createdAt?.seconds ? new Date(h.createdAt.seconds * 1000).toLocaleString() : ''}{h.note ? ` · ${h.note}` : ''}</Text>
                        {h.error ? <Text style={[s.rowSub, { color: '#B91C1C' }]}>{h.error}</Text> : null}
                      </View>
                      <Text style={[s.badge, { backgroundColor: statusColor(h.status) }]}>{h.status}</Text>
                      <TouchableOpacity onPress={() => refreshStatus(h)} style={{ marginLeft: 6 }}>
                        <MaterialIcons name="refresh" size={20} color="#3b82f6" />
                      </TouchableOpacity>
                    </View>
                  ))}
                </View>
              )}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </>
  );
}

const s = StyleSheet.create({
  btn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', paddingHorizontal: 8, paddingVertical: 5, borderRadius: 4, gap: 4, minWidth: 30, marginBottom: 4, backgroundColor: '#0d9488' },
  btnText: { color: '#fff', fontSize: 10, fontWeight: '600' },
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  sheet: { backgroundColor: '#fff', borderTopLeftRadius: 16, borderTopRightRadius: 16, padding: 16, maxHeight: '92%', width: '100%', maxWidth: 560, alignSelf: 'center' },
  header: { flexDirection: 'row', alignItems: 'center', marginBottom: 8 },
  title: { fontSize: 17, fontWeight: '700', color: '#111827' },
  sub: { fontSize: 13, color: '#6b7280' },
  tabs: { flexDirection: 'row', gap: 6, marginBottom: 8 },
  tab: { flex: 1, paddingVertical: 8, borderRadius: 8, backgroundColor: '#f3f4f6', alignItems: 'center' },
  tabOn: { backgroundColor: '#FF7722' },
  tabText: { fontSize: 13, color: '#374151', fontWeight: '600' },
  tabTextOn: { color: '#fff' },
  msg: { fontSize: 13, marginBottom: 8, fontWeight: '600' },
  fieldWrap: { marginBottom: 10 },
  label: { fontSize: 12, color: '#374151', fontWeight: '600', marginBottom: 4 },
  input: { borderWidth: 1, borderColor: '#d1d5db', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8, fontSize: 14, color: '#111827' },
  primary: { backgroundColor: '#FF7722', borderRadius: 8, paddingVertical: 11, alignItems: 'center', marginTop: 4 },
  primaryText: { color: '#fff', fontWeight: '700', fontSize: 14 },
  hint: { fontSize: 12, color: '#6b7280', marginBottom: 10 },
  confirmBox: { backgroundColor: '#fef3c7', borderRadius: 8, padding: 10 },
  confirmText: { fontSize: 13, color: '#92400e', marginBottom: 8, fontWeight: '600' },
  row: { flexDirection: 'row', alignItems: 'center', paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: '#f3f4f6' },
  rowMain: { fontSize: 13, color: '#111827', fontWeight: '600' },
  rowSub: { fontSize: 11, color: '#6b7280' },
  badge: { color: '#fff', fontSize: 10, fontWeight: '700', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4, overflow: 'hidden' },
});

export default BeneficiaryPayoutButton;
