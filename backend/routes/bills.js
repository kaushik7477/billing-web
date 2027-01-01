const express = require('express');
const router = express.Router();
const { db } = require('../db');
const { verifyToken } = require('../middleware/auth');
const { broadcastChange } = require('../events');
const { calculateRoundOff } = require('../utils/roundOff');

async function applyHotelRoundOff(hotelId, netTotal, overrideEnabled) {
  const hotel = await db.getHotelById(hotelId);
  const enabled = overrideEnabled !== undefined
    ? Boolean(overrideEnabled)
    : (hotel?.roundOffEnabled !== false && hotel?.roundOffMode !== 'NONE');
  return calculateRoundOff(netTotal, {
    enabled,
    mode: enabled ? 'NEAREST_RUPEE' : 'NONE'
  });
}

// Helper to generate unique sequential invoice number
// Supports:
// 1. Independent Non-GST series (10001, 10002...)
// 2. Hotel-configured GST series: 'numeric' (1769, 1770...) or 'standard' (HSP/26/00001...)
async function generateNextInvoiceNo(hotelId, hotelName = '', isNonGST = false) {
  const hotel = await db.getHotelById(hotelId);
  const allBills = await db.getBills({ hotelId });

  // 1. NON-GST (META DATA) INVOICE SERIES
  if (isNonGST) {
    const rawStart = Number(hotel?.nonGstStartNumber);
    const startNum = (!rawStart || rawStart < 1000) ? 10001 : rawStart;
    let maxSeq = 0;

    for (const b of allBills) {
      if (b.isNonGST) {
        const num = parseInt(b.invoiceNo, 10);
        if (!isNaN(num) && num > maxSeq) {
          maxSeq = num;
        }
      }
    }

    const nextSeq = maxSeq >= startNum ? maxSeq + 1 : startNum;
    return {
      isNonGST: true,
      nextSeq,
      nextInvoiceNo: String(nextSeq)
    };
  }

  // 2. STANDARD / NUMERIC GST INVOICE SERIES
  const format = hotel?.invoiceFormat || 'standard';

  if (format === 'numeric') {
    const startNum = Number(hotel?.customInvoiceStart) || 1;
    let maxSeq = 0;

    for (const b of allBills) {
      if (!b.isNonGST) {
        const raw = String(b.invoiceNo || '').trim();
        if (/^\d+$/.test(raw)) {
          const num = parseInt(raw, 10);
          if (!isNaN(num) && num > maxSeq) {
            maxSeq = num;
          }
        }
      }
    }

    const nextSeq = maxSeq >= startNum ? maxSeq + 1 : startNum;
    return {
      isNonGST: false,
      invoiceFormat: 'numeric',
      nextSeq,
      nextInvoiceNo: String(nextSeq)
    };
  }

  // Standard Format with prefix e.g. HR/26/00001, HS/26/00001
  let prefix = 'HR';
  if (hotelId === 'hotel-1' || /rojana/i.test(hotelName || '')) {
    prefix = 'HR';
  } else if (hotelId === 'hotel-2' || /serena|sagar\s*priya/i.test(hotelName || '')) {
    prefix = 'HS';
  } else if (hotelId === 'hotel-3' || /ocean\s*bliss|sea\s*pearl/i.test(hotelName || '')) {
    prefix = 'HOB';
  } else if (hotelName) {
    prefix = hotelName
      .replace(/[^a-zA-Z\s]/g, '')
      .split(/\s+/)
      .map(w => w[0])
      .join('')
      .toUpperCase() || 'HB';
  }

  const yy = String(new Date().getFullYear()).slice(-2); // e.g. "27"
  const prefixYear = `${prefix}/${yy}/`;

  // Continue sequence across years (e.g. HOB/26/00043 -> HOB/27/00044)
  const validPrefixes = [prefix];
  if (hotelId === 'hotel-2') validPrefixes.push('HSP');
  if (hotelId === 'hotel-3') validPrefixes.push('HSP2');
  const seqRegex = new RegExp(`^(${validPrefixes.join('|')})/\\d{2}/(\\d+)$`);

  let maxSeq = 0;
  for (const b of allBills) {
    if (!b.isNonGST && b.invoiceNo) {
      const match = String(b.invoiceNo).trim().match(seqRegex);
      if (match) {
        const num = parseInt(match[2], 10);
        if (!isNaN(num) && num > maxSeq) {
          maxSeq = num;
        }
      }
    }
  }

  const customStart = Number(hotel?.customInvoiceStart) || 1;
  const nextSeq = maxSeq >= customStart ? maxSeq + 1 : customStart;
  const nextInvoiceNo = `${prefixYear}${String(nextSeq).padStart(5, '0')}`;
  return {
    isNonGST: false,
    invoiceFormat: 'standard',
    prefix,
    yy,
    nextSeq,
    nextInvoiceNo
  };
}

// GET /api/bills/next-invoice-no (Fetch next sequential invoice number for a property)
router.get('/next-invoice-no', async (req, res) => {
  try {
    const { hotelId, hotelName, isNonGST } = req.query;
    if (!hotelId) {
      return res.status(400).json({ success: false, message: 'hotelId is required' });
    }
    const info = await generateNextInvoiceNo(hotelId, hotelName, isNonGST === 'true' || isNonGST === true);
    res.json({ success: true, ...info });
  } catch (err) {
    console.error('Error getting next invoice no:', err);
    res.status(500).json({ success: false, message: 'Failed to generate next invoice number' });
  }
});

// Per-hotel async lock to serialize bill creation and guarantee zero skipped or duplicate serials
const hotelCreationLocks = new Map();
function withHotelLock(hotelId, task) {
  const key = String(hotelId || 'default');
  const prev = hotelCreationLocks.get(key) || Promise.resolve();
  const next = prev.then(task, task);
  hotelCreationLocks.set(key, next.catch(() => {}));
  return next;
}

// POST /api/bills (Create new bill)
router.post('/', async (req, res) => {
  try {
    const billData = req.body;

    if (!billData.hotelId || !billData.customerName || !billData.roomNumber || billData.netTotal === undefined) {
      return res.status(400).json({ success: false, message: 'Missing required bill fields (hotelId, customerName, roomNumber, netTotal).' });
    }

    const isNonGST = Boolean(billData.isNonGST);

    const savedBill = await withHotelLock(billData.hotelId, async () => {
      // Always assign the exact next sequential invoice number (maxSeq + 1) so numbers never skip or collide
      const { nextInvoiceNo } = await generateNextInvoiceNo(billData.hotelId, billData.hotelName, isNonGST);
      billData.invoiceNo = nextInvoiceNo;
      if (isNonGST) {
        billData.nonGstInvoiceNo = nextInvoiceNo;
        if (!billData.gstInvoiceNo || String(billData.gstInvoiceNo).includes('-2026-')) {
          billData.gstInvoiceNo = '';
        }
      } else {
        billData.gstInvoiceNo = nextInvoiceNo;
      }

      // Calculate round-off & payable total from netTotal (without altering taxable subtotal or GST)
      const net = Math.round((parseFloat(billData.netTotal) || 0) * 100) / 100;
      const gstTotal = Math.round((parseFloat(billData.totalGst) || 0) * 100) / 100;
      const { net_total, round_off, payable_total } = await applyHotelRoundOff(billData.hotelId, net, billData.roundOffEnabled);
      billData.gst_total = gstTotal;
      billData.netTotal = net_total;
      billData.net_total = net_total;
      billData.roundOff = round_off;
      billData.round_off = round_off;
      billData.payableTotal = payable_total;
      billData.payable_total = payable_total;
      billData.roundOffLedgerAccount = 'Round Off';

      const adv = Math.round((parseFloat(billData.advancePaid) || 0) * 100) / 100;
      const balance = Math.round((payable_total - adv) * 100) / 100;
      billData.balanceDue = balance;
      billData.paymentStatus = balance <= 0 ? 'PAID' : 'DUE';
      billData.billStatus = billData.billStatus || 'SAVED';

      return await db.createBill(billData);
    });

    // Automatically mark the room as occupied by this guest
    if (billData.roomNumber && billData.hotelId) {
      await db.assignRoom(
        billData.hotelId, 
        billData.roomNumber, 
        billData.customerName, 
        savedBill.id || savedBill._id, 
        savedBill.invoiceNo,
        billData.checkInDateTime,
        billData.checkOutDateTime
      );
    }

    // Broadcast instant sync event to all open tabs and devices
    broadcastChange('ROOMS_UPDATED', { hotelId: billData.hotelId, action: 'CHECKIN', roomNumber: billData.roomNumber });
    broadcastChange('BILLS_UPDATED', { hotelId: billData.hotelId, action: 'CREATE' });

    res.status(201).json({
      success: true,
      message: `Invoice ${savedBill.invoiceNo} saved successfully.`,
      bill: savedBill
    });
  } catch (err) {
    console.error('Error creating bill:', err);
    res.status(500).json({ success: false, message: 'Failed to save invoice.' });
  }
});

// GET /api/bills (Query bills with filters)
// Query params: hotelId, billStatus, startDate, endDate, paymentMode, paymentStatus
router.get('/', async (req, res) => {
  try {
    const { hotelId, billStatus, startDate, endDate, paymentMode, paymentStatus } = req.query;
    const filter = { hotelId, startDate, endDate, paymentMode, paymentStatus };
    let bills = await db.getBills(filter);

    // Filter by billStatus ('SAVED' vs 'CLOSED') if provided
    if (billStatus && billStatus !== 'all') {
      if (billStatus === 'SAVED') {
        bills = bills.filter(b => b.billStatus !== 'CLOSED');
      } else if (billStatus === 'CLOSED') {
        bills = bills.filter(b => b.billStatus === 'CLOSED');
      }
    }

    res.json({ success: true, count: bills.length, bills });
  } catch (err) {
    console.error('Error fetching bills:', err);
    res.status(500).json({ success: false, message: 'Failed to retrieve bills.' });
  }
});

// GET /api/bills/:id (Get single bill)
router.get('/:id', async (req, res) => {
  try {
    const bill = await db.getBillById(req.params.id);
    if (!bill) {
      return res.status(404).json({ success: false, message: 'Bill not found.' });
    }
    res.json({ success: true, bill });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to retrieve bill.' });
  }
});

// PUT /api/bills/:id (Update existing saved bill)
router.put('/:id', async (req, res) => {
  try {
    const updateData = req.body;
    const existing = await db.getBillById(req.params.id);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Bill not found.' });
    }

    if (updateData.isNonGST !== undefined) {
      const targetIsNonGST = Boolean(updateData.isNonGST);
      let currentInv = updateData.invoiceNo || existing.invoiceNo;
      const isCurrentlyNonGstSeq = /^\d+$/.test(String(currentInv).trim()) && parseInt(currentInv, 10) >= 10000;

      if (targetIsNonGST && !isCurrentlyNonGstSeq) {
        if (existing.nonGstInvoiceNo) {
          updateData.invoiceNo = existing.nonGstInvoiceNo;
        } else {
          const { nextInvoiceNo } = await generateNextInvoiceNo(existing.hotelId, existing.hotelName, true);
          updateData.invoiceNo = nextInvoiceNo;
          updateData.nonGstInvoiceNo = nextInvoiceNo;
        }
        updateData.cgst = 0;
        updateData.sgst = 0;
        updateData.totalGst = 0;
        updateData.netTotal = updateData.subtotal || existing.subtotal;
      } else if (!targetIsNonGST && isCurrentlyNonGstSeq) {
        if (existing.gstInvoiceNo) {
          updateData.invoiceNo = existing.gstInvoiceNo;
        } else {
          const { nextInvoiceNo } = await generateNextInvoiceNo(existing.hotelId, existing.hotelName, false);
          updateData.invoiceNo = nextInvoiceNo;
          updateData.gstInvoiceNo = nextInvoiceNo;
        }
        const sub = updateData.subtotal || existing.subtotal || 0;
        const rate = sub >= 1000 ? 0.025 : 0;
        const cgst = Math.round(sub * rate * 100) / 100;
        const sgst = Math.round(sub * rate * 100) / 100;
        const totalGst = Math.round((cgst + sgst) * 100) / 100;
        updateData.cgst = cgst;
        updateData.sgst = sgst;
        updateData.totalGst = totalGst;
        updateData.netTotal = Math.round((sub + totalGst) * 100) / 100;
      }
    }

    // Always sync round_off, payable_total, and net_total cleanly
    const effectiveNet = Math.round((parseFloat(updateData.netTotal !== undefined ? updateData.netTotal : existing.netTotal) || 0) * 100) / 100;
    const effectiveGst = Math.round((parseFloat(updateData.totalGst !== undefined ? updateData.totalGst : existing.totalGst) || 0) * 100) / 100;
    const { net_total, round_off, payable_total } = await applyHotelRoundOff(existing.hotelId, effectiveNet, updateData.roundOffEnabled);
    updateData.gst_total = effectiveGst;
    updateData.netTotal = net_total;
    updateData.net_total = net_total;
    updateData.roundOff = round_off;
    updateData.round_off = round_off;
    updateData.payableTotal = payable_total;
    updateData.payable_total = payable_total;
    updateData.roundOffLedgerAccount = 'Round Off';

    const effectiveAdvance = Math.round((parseFloat(updateData.advancePaid !== undefined ? updateData.advancePaid : existing.advancePaid) || 0) * 100) / 100;
    const balance = Math.round((payable_total - effectiveAdvance) * 100) / 100;
    updateData.balanceDue = balance;
    updateData.paymentStatus = balance <= 0 ? 'PAID' : 'DUE';

    const updated = await db.updateBill(req.params.id, updateData);
    if (!updated) {
      return res.status(404).json({ success: false, message: 'Bill not found.' });
    }

    // Keep room assigned & release any vacated room(s)
    if (updated.roomNumber && updated.hotelId) {
      await db.assignRoom(
        updated.hotelId, 
        updated.roomNumber, 
        updated.customerName, 
        updated.id || updated._id || req.params.id, 
        updated.invoiceNo,
        updated.checkInDateTime,
        updated.checkOutDateTime
      );
    }

    broadcastChange('ROOMS_UPDATED', { hotelId: updated.hotelId, action: 'UPDATE' });
    broadcastChange('BILLS_UPDATED', { hotelId: updated.hotelId, action: 'UPDATE' });

    res.json({
      success: true,
      message: `Invoice ${updated.invoiceNo} updated successfully.`,
      bill: updated
    });
  } catch (err) {
    console.error('Error updating bill:', err);
    res.status(500).json({ success: false, message: 'Failed to update bill.' });
  }
});

// POST /api/bills/:id/checkout (Checkout & finalize bill -> 30-min housekeeping cycle)
// Supports finalizing dynamically as GST Tax Invoice OR Non-GST Bill based on manager's checkout state
router.post('/:id/checkout', async (req, res) => {
  try {
    const bill = await db.getBillById(req.params.id);
    if (!bill) {
      return res.status(404).json({ success: false, message: 'Bill not found.' });
    }

    const { isNonGST, invoiceNo, paymentMode, gstInvoiceNo, nonGstInvoiceNo } = req.body || {};
    const targetIsNonGST = isNonGST !== undefined ? Boolean(isNonGST) : Boolean(bill.isNonGST);

    let finalInvoiceNo = invoiceNo || bill.invoiceNo;
    const additionalUpdates = {
      isNonGST: targetIsNonGST
    };

    if (paymentMode) {
      additionalUpdates.paymentMode = paymentMode;
    }
    if (gstInvoiceNo) additionalUpdates.gstInvoiceNo = gstInvoiceNo;
    if (nonGstInvoiceNo) additionalUpdates.nonGstInvoiceNo = nonGstInvoiceNo;

    const sub = parseFloat(req.body.subtotal) || parseFloat(bill.subtotal) || parseFloat(bill.baseAccommodation) || 0;
    additionalUpdates.subtotal = sub;

    if (targetIsNonGST) {
      // Must be Non-GST sequence (>= 10000, starts with nonGstStartNumber)
      const isCurrentlyNonGstSeq = /^\d+$/.test(String(finalInvoiceNo).trim()) && parseInt(finalInvoiceNo, 10) >= 10000;
      if (!isCurrentlyNonGstSeq) {
        if (bill.nonGstInvoiceNo && /^\d+$/.test(String(bill.nonGstInvoiceNo).trim()) && parseInt(bill.nonGstInvoiceNo, 10) >= 10000) {
          finalInvoiceNo = bill.nonGstInvoiceNo;
        } else {
          const { nextInvoiceNo } = await generateNextInvoiceNo(bill.hotelId, bill.hotelName, true);
          finalInvoiceNo = nextInvoiceNo;
          additionalUpdates.nonGstInvoiceNo = nextInvoiceNo;
        }
      }
      additionalUpdates.invoiceNo = finalInvoiceNo;
      additionalUpdates.cgst = 0;
      additionalUpdates.sgst = 0;
      additionalUpdates.totalGst = 0;
      additionalUpdates.netTotal = sub;
    } else {
      // Must be GST sequence (either formatted with prefix like HS/26/00001 or numeric < 10000)
      const isCurrentlyNonGstSeq = /^\d+$/.test(String(finalInvoiceNo).trim()) && parseInt(finalInvoiceNo, 10) >= 10000;
      if (isCurrentlyNonGstSeq) {
        if (bill.gstInvoiceNo && (!/^\d+$/.test(String(bill.gstInvoiceNo).trim()) || parseInt(bill.gstInvoiceNo, 10) < 10000)) {
          finalInvoiceNo = bill.gstInvoiceNo;
        } else {
          const { nextInvoiceNo } = await generateNextInvoiceNo(bill.hotelId, bill.hotelName, false);
          finalInvoiceNo = nextInvoiceNo;
          additionalUpdates.gstInvoiceNo = nextInvoiceNo;
        }
      }
      additionalUpdates.invoiceNo = finalInvoiceNo;
      const rate = sub >= 1000 ? 0.025 : 0;
      const cgst = Math.round(sub * rate * 100) / 100;
      const sgst = Math.round(sub * rate * 100) / 100;
      const totalGst = Math.round((cgst + sgst) * 100) / 100;
      additionalUpdates.cgst = cgst;
      additionalUpdates.sgst = sgst;
      additionalUpdates.totalGst = totalGst;
      additionalUpdates.netTotal = Math.round((sub + totalGst) * 100) / 100;
    }

    if (req.body.amountInWords) {
      additionalUpdates.amountInWords = req.body.amountInWords;
    }

    const { net_total, round_off, payable_total } = await applyHotelRoundOff(bill.hotelId, additionalUpdates.netTotal, req.body?.roundOffEnabled);
    additionalUpdates.gst_total = additionalUpdates.totalGst;
    additionalUpdates.netTotal = net_total;
    additionalUpdates.net_total = net_total;
    additionalUpdates.roundOff = round_off;
    additionalUpdates.round_off = round_off;
    additionalUpdates.payableTotal = payable_total;
    additionalUpdates.payable_total = payable_total;
    additionalUpdates.roundOffLedgerAccount = 'Round Off';

    const closed = await db.checkoutBill(req.params.id, additionalUpdates);
    if (!closed) {
      return res.status(404).json({ success: false, message: 'Bill not found.' });
    }

    broadcastChange('ROOMS_UPDATED', { hotelId: closed.hotelId, action: 'CHECKOUT', roomNumber: closed.roomNumber });
    broadcastChange('BILLS_UPDATED', { hotelId: closed.hotelId, action: 'CHECKOUT' });

    res.json({
      success: true,
      message: `Guest checked out! Invoice ${closed.invoiceNo} finalized as ${closed.isNonGST ? 'Non-GST Bill' : 'Tax Invoice'}. Room ${closed.roomNumber} entered 30-min housekeeping.`,
      bill: closed
    });
  } catch (err) {
    console.error('Error checking out bill:', err);
    res.status(500).json({ success: false, message: 'Failed to checkout bill.' });
  }
});

// DELETE /api/bills/:id (Delete bill)
router.delete('/:id', verifyToken, async (req, res) => {
  try {
    const success = await db.deleteBill(req.params.id);
    if (!success) {
      return res.status(404).json({ success: false, message: 'Bill not found or already deleted.' });
    }
    broadcastChange('BILLS_UPDATED', { action: 'DELETE' });
    broadcastChange('ROOMS_UPDATED', { action: 'DELETE' });
    res.json({ success: true, message: 'Bill deleted successfully.' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to delete bill.' });
  }
});

module.exports = router;
