import { Request, Response, NextFunction } from "express";
import { Order } from "../models/Order.js";
import { Payment } from "../models/Payment.js";
import { Product } from "../models/Product.js";
import { AuthRequest } from "../middleware/auth.js";
import { RazorpayService } from "../services/razorpayService.js";
import { sendShopOwnerNotification, sendWhatsAppMessage } from "../services/whatsappService.js";
import { isErnakulamPincode } from "../utils/pincode.js";
import { reconcileOrderWithRazorpay } from "./paymentController.js";

export const createOrder = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    if (!req.user) {
      res.status(401).json({
        success: false,
        message: "Authentication required. Please log in to your account to place an order.",
      });
      return;
    }

    const { items, shippingAddress, paymentMethod = "Razorpay", notes } = req.body;

    if (!items || items.length === 0) {
      res.status(400).json({ success: false, message: "Order must contain at least one item" });
      return;
    }

    if (!shippingAddress || !shippingAddress.pincode || !shippingAddress.phone) {
      res.status(400).json({ success: false, message: "Valid shipping address is required" });
      return;
    }

    // Calculate totals and verify items
    let subtotal = 0;
    const verifiedItems = [];

    for (const item of items) {
      const rawId = item.productId || item._id || item.product?.id || item.product?._id;
      const slug = item.slug || item.product?.slug;
      const itemName = item.name || item.product?.name;

      let product = null;
      if (rawId && typeof rawId === "string" && rawId.match(/^[0-9a-fA-F]{24}$/)) {
        product = await Product.findById(rawId);
      }
      
      if (!product && slug) {
        product = await Product.findOne({ slug: String(slug).trim() });
      }

      if (!product && rawId && typeof rawId === "string") {
        product = await Product.findOne({ slug: rawId.trim() });
      }

      if (!product && itemName) {
        product = await Product.findOne({
          $or: [
            { name: itemName.trim() },
            { name: new RegExp(`^${itemName.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
          ],
        });
      }

      if (!product) {
        res.status(400).json({ success: false, message: `Product not found: ${itemName || rawId}` });
        return;
      }

      if (product.isActive === false) {
        res.status(400).json({
          success: false,
          message: `'${product.name}' is currently unavailable/deactivated and cannot be ordered.`,
        });
        return;
      }

      if (product.stock < item.quantity) {
        res.status(400).json({
          success: false,
          message: `Insufficient stock for ${product.name}. Available: ${product.stock}`,
        });
        return;
      }

      const itemTotal = product.price * item.quantity;
      subtotal += itemTotal;

      verifiedItems.push({
        productId: product._id,
        slug: product.slug,
        name: product.name,
        category: product.category,
        image: product.images[0] || "",
        price: product.price,
        quantity: item.quantity,
        selectedVariant: item.selectedVariant,
        weightKg: product.weightKg || 0.5,
      });
    }

    // Check if any item belongs to the restricted "Aquariums & Tanks" category
    const hasTankItem = verifiedItems.some(
      (item: any) => item.category === "aquariums-tanks"
    );

    const fullAddr = `${shippingAddress.houseBuilding || ""} ${shippingAddress.street || ""} ${shippingAddress.city || ""}`;
    const isLocalZone = await isErnakulamPincode(shippingAddress.pincode, fullAddr);

    if (hasTankItem && !isLocalZone) {
      res.status(400).json({
        success: false,
        message:
          "Fragile Glass Tank Policy: Glass aquarium tanks are only available for local delivery in Ernakulam / Kochi (pincodes 682xxx / 683xxx) via Porter to prevent transit damage. Please update your delivery address or remove the tank.",
      });
      return;
    }

    const resolvedDeliveryMethod: "courier" | "porter" = hasTankItem
      ? "porter"
      : (isLocalZone && req.body.deliveryMethod === "porter")
      ? "porter"
      : (req.body.deliveryMethod as "courier" | "porter") || "courier";

    const totalWeightKg = verifiedItems.reduce(
      (sum, item) => sum + (Number(item.weightKg) || 0.5) * item.quantity,
      0
    );

    let deliveryFee = 0;
    if (resolvedDeliveryMethod === "porter") {
      // Porter delivery is handled manually by store team; charges are extra (payable directly on delivery)
      deliveryFee = 0;
    } else {
      // Standard Courier: All orders charged via Shiprocket live rate (or weight-tiered fallback)
      if (typeof req.body.deliveryFee === "number" && req.body.deliveryFee > 0) {
        deliveryFee = Math.round(req.body.deliveryFee);
      } else if (totalWeightKg <= 0.5) {
        deliveryFee = 60;
      } else if (totalWeightKg <= 1.0) {
        deliveryFee = 90;
      } else {
        deliveryFee = Math.round(90 + Math.ceil(totalWeightKg - 1.0) * 45);
      }
    }

    const discount = 0;
    const total = subtotal + deliveryFee - discount;

    const orderNumber = `AQ-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;

    const order = await Order.create({
      orderNumber,
      userId: req.user ? req.user._id : undefined,
      items: verifiedItems,
      shippingAddress,
      subtotal,
      deliveryFee,
      discount,
      total,
      deliveryMethod: resolvedDeliveryMethod,
      paymentMethod,
      paymentStatus: "Pending",
      orderStatus: "Placed",
      notes,
    });

    let razorpayOrder = null;
    if (paymentMethod === "Razorpay") {
      try {
        razorpayOrder = await RazorpayService.createOrder(total, order.orderNumber, {
          orderId: order._id.toString(),
          orderNumber: order.orderNumber,
        });

        await Payment.create({
          orderId: order._id,
          razorpayOrderId: razorpayOrder.id,
          amount: total,
          currency: "INR",
          status: "created",
        });
      } catch (err: any) {
        console.warn("⚠️ Razorpay order creation failed (Check credentials in .env):", err.message);
      }
    }

    // Generate & Dispatch Automated Shop Owner Notification
    const shopOwnerWhatsappUrl = await sendShopOwnerNotification({
      orderNumber: order.orderNumber,
      customerName: shippingAddress.fullName,
      customerPhone: shippingAddress.phone,
      shippingAddress,
      items: verifiedItems.map((i) => ({ name: i.name, quantity: i.quantity, price: i.price })),
      subtotal,
      deliveryFee,
      total,
      paymentMethod,
      deliveryMethod: resolvedDeliveryMethod,
      notes,
    });

    res.status(201).json({
      success: true,
      message: "Order placed successfully",
      data: {
        order,
        razorpayOrder,
        shopOwnerWhatsappUrl,
      },
    });
  } catch (error) {
    next(error);
  }
};

export const getOrders = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    // 1. Authenticated Admin -> return ALL orders
    if (req.user && req.user.role === "admin") {
      const orders = await Order.find({}).sort({ createdAt: -1 });
      res.json({
        success: true,
        data: orders,
      });
      return;
    }

    // 2. Authenticated Customer -> return ONLY their confirmed/paid orders
    if (req.user) {
      const orders = await Order.find({
        userId: req.user._id,
        paymentStatus: { $in: ["PAID", "Paid"] },
      }).sort({ createdAt: -1 });
      res.json({
        success: true,
        data: orders,
      });
      return;
    }

    // 3. Unauthenticated guest customer storefront session -> return empty list
    res.json({
      success: true,
      data: [],
    });
  } catch (error) {
    next(error);
  }
};

export const getOrderByIdOrNumber = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const identifier = String(req.params.identifier);

    const order = await Order.findOne({
      $or: [{ _id: identifier.match(/^[0-9a-fA-F]{24}$/) ? identifier : null }, { orderNumber: identifier }],
    });

    if (!order) {
      res.status(404).json({ success: false, message: "Order not found" });
      return;
    }

    let finalOrder = order;
    if (order.paymentStatus !== "PAID" && order.paymentStatus !== "Paid" && order.razorpayOrderId) {
      try {
        const reconciliation = await reconcileOrderWithRazorpay(order);
        if (reconciliation.isPaid && reconciliation.order) {
          finalOrder = reconciliation.order;
        }
      } catch (recErr) {
        console.warn("⚠️ Reconcile check in getOrderByIdOrNumber error:", recErr);
      }
    }

    res.json({
      success: true,
      data: finalOrder,
    });
  } catch (error) {
    next(error);
  }
};

export const updateOrderStatus = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const { orderStatus, paymentStatus } = req.body;

    const orderIdStr = String(id);
    const isMongoId = orderIdStr.match(/^[0-9a-fA-F]{24}$/);
    const filter = isMongoId ? { _id: orderIdStr } : { orderNumber: orderIdStr };

    const existing = await Order.findOne(filter);
    if (!existing) {
      res.status(404).json({ success: false, message: "Order not found" });
      return;
    }

    const updateData: Record<string, any> = {};
    if (orderStatus) {
      updateData.orderStatus = orderStatus;
      if (String(orderStatus).toUpperCase() === "DELIVERED" && !existing.deliveredAt) {
        updateData.deliveredAt = new Date();
      }
    }
    if (paymentStatus) updateData.paymentStatus = paymentStatus;

    const order = await Order.findOneAndUpdate(filter, updateData, { new: true });

    res.json({
      success: true,
      message: "Order status updated",
      data: order,
    });
  } catch (error) {
    next(error);
  }
};

const RETURN_WINDOW_MS = 24 * 60 * 60 * 1000;

export const requestOrderReturn = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    if (!req.user) {
      res.status(401).json({ success: false, message: "Authentication required" });
      return;
    }

    const { id } = req.params;
    const { reason } = req.body as { reason?: string };

    if (!reason || typeof reason !== "string" || reason.trim().length < 5) {
      res.status(400).json({
        success: false,
        message: "Please provide a clear reason for your return request (at least 5 characters).",
      });
      return;
    }

    const orderIdStr = String(id);
    const isMongoId = orderIdStr.match(/^[0-9a-fA-F]{24}$/);
    const filter = isMongoId ? { _id: orderIdStr } : { orderNumber: orderIdStr };

    const order = await Order.findOne(filter);
    if (!order) {
      res.status(404).json({ success: false, message: "Order not found" });
      return;
    }

    if (req.user.role !== "admin" && order.userId?.toString() !== req.user._id.toString()) {
      res.status(403).json({ success: false, message: "Not authorized to request a return for this order" });
      return;
    }

    const isPorter =
      order.deliveryMethod === "porter" ||
      Boolean(order.notes && order.notes.toLowerCase().includes("porter"));

    if (isPorter) {
      res.status(400).json({
        success: false,
        message: "Porter local deliveries are handled manually. Please inspect at doorstep or contact our WhatsApp support.",
      });
      return;
    }

    if (String(order.orderStatus).toUpperCase() !== "DELIVERED") {
      res.status(400).json({
        success: false,
        message: "Return requests can only be submitted after the order has been delivered.",
      });
      return;
    }

    const existingReturnStatus = order.returnRequest?.status || "NONE";
    if (["REQUESTED", "APPROVED", "COMPLETED"].includes(existingReturnStatus)) {
      res.status(400).json({
        success: false,
        message: `A return request is already ${existingReturnStatus.toLowerCase()} for this order.`,
      });
      return;
    }

    const deliveredReference = order.deliveredAt || order.shiprocket?.lastTrackedAt || order.updatedAt;
    const elapsedMs = Date.now() - new Date(deliveredReference).getTime();

    if (elapsedMs > RETURN_WINDOW_MS) {
      res.status(400).json({
        success: false,
        message: "Return window has expired. Courier returns are only eligible within 24 hours of delivery.",
      });
      return;
    }

    order.returnRequest = {
      requested: true,
      status: "REQUESTED",
      reason: reason.trim(),
      requestedAt: new Date(),
    };
    await order.save();

    try {
      const ownerPhone = process.env.SHOP_OWNER_WHATSAPP || "919847621685";
      await sendWhatsAppMessage(
        ownerPhone,
        `🔄 *Return Request Received*\nOrder: #${order.orderNumber}\nCustomer: ${order.shippingAddress?.fullName} (${order.shippingAddress?.phone})\nAmount: ₹${order.total}\nReason: ${reason.trim()}`
      );
    } catch (waErr) {
      console.warn("⚠️ Failed to send WhatsApp return notification:", waErr);
    }

    res.json({
      success: true,
      message: "Return request submitted successfully. Our team will review and contact you shortly.",
      data: order,
    });
  } catch (error) {
    next(error);
  }
};

export const updateReturnRequestStatus = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const { status, adminNote } = req.body as {
      status?: "APPROVED" | "REJECTED" | "COMPLETED";
      adminNote?: string;
    };

    if (!status || !["APPROVED", "REJECTED", "COMPLETED"].includes(status)) {
      res.status(400).json({
        success: false,
        message: "Invalid return status. Must be APPROVED, REJECTED, or COMPLETED.",
      });
      return;
    }

    const orderIdStr = String(id);
    const isMongoId = orderIdStr.match(/^[0-9a-fA-F]{24}$/);
    const filter = isMongoId ? { _id: orderIdStr } : { orderNumber: orderIdStr };

    const order = await Order.findOne(filter);
    if (!order) {
      res.status(404).json({ success: false, message: "Order not found" });
      return;
    }

    order.returnRequest = {
      requested: true,
      status,
      reason: order.returnRequest?.reason || "",
      requestedAt: order.returnRequest?.requestedAt || new Date(),
      resolvedAt: new Date(),
      adminNote: adminNote?.trim() || order.returnRequest?.adminNote,
    };
    await order.save();

    res.json({
      success: true,
      message: `Return request marked as ${status}`,
      data: order,
    });
  } catch (error) {
    next(error);
  }
};

export const deleteOrder = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const orderIdStr = String(id);
    const isMongoId = orderIdStr.match(/^[0-9a-fA-F]{24}$/);
    const filter = isMongoId ? { _id: orderIdStr } : { orderNumber: orderIdStr };

    const order = await Order.findOneAndDelete(filter);
    if (!order) {
      res.status(404).json({ success: false, message: "Order not found" });
      return;
    }

    res.json({
      success: true,
      message: "Order removed successfully",
      data: { id: order._id, orderNumber: order.orderNumber },
    });
  } catch (error) {
    next(error);
  }
};

