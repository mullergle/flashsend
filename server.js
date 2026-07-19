require("dotenv").config();

const express = require("express");
const cors = require("cors");
const { createClient } = require("@supabase/supabase-js");

const app = express();

app.use(cors());
app.use(express.json());

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Test Route
app.get("/", (req, res) => {
    res.send("FlashSend Backend Running...");
});

// Test Database Connection
app.get("/test-db", async (req, res) => {

    const { data, error } = await supabase
        .from("claims")
        .select("*")
        .limit(5);

    if (error) {
        return res.status(500).json(error);
    }

    res.json(data);
});

const PORT = process.env.PORT || 3000;

app.post("/submit-claim", async (req, res) => {

    const {
        fullname,
        email,
        phone,
        bvn,
        nin,
        token,
        trading_id,
        trading_type
    } = req.body;

    const { data, error } = await supabase
        .from("claims")
        .insert([
            {
                fullname,
                email,
                phone,
                bvn,
                nin,
                token,
                trading_id,
                trading_type,
                status: "Pending"
            }
        ])
        .select();

    if (error) {
        return res.status(500).json({
            success: false,
            message: error.message
        });
    }

    res.json({
        success: true,
        message: "Claim submitted successfully",
        data
    });

});

app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});